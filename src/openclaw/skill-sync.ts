import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const PROCESS_STARTED_AT = new Date(Date.now() - process.uptime() * 1000).toISOString();
const LOCK_STALE_MS = 5 * 60_000;
const CLEANUP_GENERATION = 'old';
const STATE_DIRECTORY_PREFIX = 'skill-';
const OPENCLAW_SUPPORT_MANIFEST_PATH = fileURLToPath(
  new URL('../../support/openclaw-versions.json', import.meta.url),
);

type EntryType = 'directory' | 'file';
type Phase =
  | 'PREPARED'
  | 'OLD_MOVED'
  | 'NEW_INSTALLED'
  | 'BASELINE_COMMITTED'
  | 'CLEANUP_STARTED'
  | 'CLEANUP_COMPLETE';
type Operation = 'install' | 'update' | 'remove' | 'migrate';
interface LockObservation {
  dev: number;
  ino: number;
  identity: string;
  state: string;
  reclaimable: boolean;
}

export interface CleanupEntry {
  path: string;
  type: EntryType;
  byteLength?: number;
  sha256?: string;
}

interface TreeEntry extends CleanupEntry {
  sourcePath: string;
  content?: Buffer;
}

interface Baseline {
  schemaVersion: 1;
  skillName: string;
  rootKey: string;
  targetDigest: string;
  inventoryDigest: string;
  inventory: CleanupEntry[];
}

interface Pending {
  schemaVersion: 1;
  operationId: string;
  operation: Operation;
  phase: Phase;
  skillName: string;
  rootKey: string;
  newDigest?: string;
  newInventory?: CleanupEntry[];
  newInventoryDigest?: string;
  oldDigest?: string;
  oldInventory?: CleanupEntry[];
  oldInventoryDigest?: string;
  cleanupInventory?: CleanupEntry[];
  cleanupInventoryDigest?: string;
  cleanupGeneration?: typeof CLEANUP_GENERATION;
  legacySource?: string;
  legacyLink?: string;
}

export type SkillSyncStatus = 'synchronized' | 'unchanged' | 'conflict' | 'failed';
export type SkillSyncAction = 'fresh' | 'adopt' | 'migrate' | 'update' | 'remove' | 'recovered';

export type SkillSyncOutcome =
  | {
      skill: string;
      status: 'synchronized';
      action: SkillSyncAction;
      resultingState: 'present' | 'absent';
    }
  | {
      skill: string;
      status: 'unchanged';
      action?: never;
      resultingState: 'present' | 'absent';
    }
  | {
      skill: string;
      status: 'conflict' | 'failed';
      action?: never;
      code?: string;
      message?: string;
    };

export interface SkillSynchronizationResult {
  ok: boolean;
  outcomes: SkillSyncOutcome[];
  synchronized: string[];
  present: string[];
  removed: string[];
  unchanged: string[];
  conflicts: string[];
  failed: string[];
}

export interface SynchronizeSkillsOptions {
  skillsSource: string;
  skillsRoot: string;
  baseDir: string;
}
export interface OpenClawSupportManifest {
  schemaVersion: 1;
  versions: Array<{
    version: string;
    skillLayout: 'managed-real-copy';
  }>;
}

export function parseOpenClawSupportManifest(value: unknown): OpenClawSupportManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_openclaw_support_manifest');
  }
  const manifest = value as Record<string, unknown>;
  if (Object.keys(manifest).sort().join(',') !== 'schemaVersion,versions' ||
      manifest.schemaVersion !== 1 || !Array.isArray(manifest.versions) ||
      manifest.versions.length === 0) {
    throw new Error('invalid_openclaw_support_manifest');
  }
  let previousKey: string | undefined;
  const versions: OpenClawSupportManifest['versions'] = [];
  for (const raw of manifest.versions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('invalid_openclaw_support_manifest');
    }
    const entry = raw as Record<string, unknown>;
    const match = typeof entry.version === 'string'
      ? /^(\d{4})\.(\d{1,2})\.(\d{1,2})$/.exec(entry.version)
      : null;
    const versionKey = match
      ? `${match[1]}.${match[2].padStart(2, '0')}.${match[3].padStart(2, '0')}`
      : '';
    if (Object.keys(entry).sort().join(',') !== 'skillLayout,version' ||
        !match || entry.skillLayout !== 'managed-real-copy' ||
        (previousKey !== undefined && previousKey >= versionKey)) {
      throw new Error('invalid_openclaw_support_manifest');
    }
    previousKey = versionKey;
    versions.push({
      version: match[0],
      skillLayout: entry.skillLayout,
    });
  }
  return { schemaVersion: 1, versions };
}
export function readOpenClawSupportManifest(
  manifestPath = OPENCLAW_SUPPORT_MANIFEST_PATH,
): OpenClawSupportManifest {
  return parseOpenClawSupportManifest(
    JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown,
  );
}

class SyncConflict extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function hash(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function u32(value: number): Buffer {
  const result = Buffer.alloc(4);
  result.writeUInt32BE(value);
  return result;
}

function u64(value: number): Buffer {
  const result = Buffer.alloc(8);
  result.writeBigUInt64BE(BigInt(value));
  return result;
}

function framePath(relativePath: string): Buffer {
  const encoded = Buffer.from(relativePath, 'utf8');
  return Buffer.concat([u32(encoded.length), encoded]);
}

function canonicalSort<T extends { path: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function inventoryDigest(entries: CleanupEntry[]): string {
  const records: Buffer[] = [Buffer.from('zigrix-cleanup-inventory-v1\0')];
  for (const entry of canonicalSort(entries)) {
    records.push(framePath(entry.path), Buffer.from([entry.type === 'directory' ? 1 : 2]));
    if (entry.type === 'file') {
      records.push(u64(entry.byteLength ?? -1), Buffer.from(entry.sha256 ?? '', 'hex'));
    }
  }
  return hash(Buffer.concat(records));
}

function treeDigest(entries: TreeEntry[]): string {
  const records: Buffer[] = [Buffer.from('zigrix-tree-v1\0')];
  for (const entry of canonicalSort(entries)) {
    records.push(framePath(entry.path), Buffer.from([entry.type === 'directory' ? 1 : 2]));
    if (entry.type === 'file') {
      const content = entry.content ?? Buffer.alloc(0);
      records.push(u64(content.length), content);
    }
  }
  return hash(Buffer.concat(records));
}

function validateRelativePath(relativePath: string): void {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes('\\')) {
    throw new SyncConflict('invalid_skill_path', `Invalid skill path: ${relativePath}`);
  }
  for (const segment of relativePath.split('/')) {
    if (!segment || segment === '.' || segment === '..' || [...segment].some((char) => char.charCodeAt(0) <= 0x1f || char.charCodeAt(0) === 0x7f)) {
      throw new SyncConflict('invalid_skill_path', `Invalid skill path: ${relativePath}`);
    }
  }
}

function validateSkillName(name: string): void {
  if (!SKILL_NAME.test(name) || name === '.' || name === '..' || name.startsWith('.zigrix')) {
    throw new SyncConflict('invalid_skill_name', `Invalid skill name: ${name}`);
  }
}

function inspectTree(root: string): TreeEntry[] {
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new SyncConflict('unsupported_skill_entry', `${root} is not a real directory`);
  }
  const entries: TreeEntry[] = [];
  const normalized = new Set<string>();
  const visit = (directory: string, prefix: string): void => {
    const names = fs.readdirSync(directory).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    for (const name of names) {
      const relativePath = prefix ? `${prefix}/${name}` : name;
      validateRelativePath(relativePath);
      const identity = relativePath.normalize('NFC').toLocaleLowerCase('en-US');
      if (normalized.has(identity)) {
        throw new SyncConflict('duplicate_skill_path', `Duplicate normalized skill path: ${relativePath}`);
      }
      normalized.add(identity);
      const fullPath = path.join(directory, name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new SyncConflict('unsupported_skill_entry', `Links are not allowed in skills: ${relativePath}`);
      }
      if (stat.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory', sourcePath: fullPath });
        visit(fullPath, relativePath);
      } else if (stat.isFile() && stat.nlink === 1) {
        const content = fs.readFileSync(fullPath);
        entries.push({
          path: relativePath,
          type: 'file',
          sourcePath: fullPath,
          content,
          byteLength: content.length,
          sha256: hash(content),
        });
      } else {
        throw new SyncConflict('unsupported_skill_entry', `Unsupported skill entry: ${relativePath}`);
      }
    }
  };
  visit(root, '');
  return canonicalSort(entries);
}

function cleanupEntries(entries: TreeEntry[]): CleanupEntry[] {
  return entries.map(({ path: relativePath, type, byteLength, sha256 }) =>
    type === 'file'
      ? { path: relativePath, type, byteLength, sha256 }
      : { path: relativePath, type },
  );
}

function fsyncPath(target: string): void {
  const descriptor = fs.openSync(target, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function fsyncParent(target: string): void {
  fsyncPath(path.dirname(target));
}

function renameDurably(source: string, destination: string): void {
  const sourceParent = path.dirname(source);
  const destinationParent = path.dirname(destination);
  fs.renameSync(source, destination);
  fsyncPath(sourceParent);
  if (destinationParent !== sourceParent) fsyncPath(destinationParent);
}

function atomicJson(target: string, value: unknown, temporaryRoot: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const temporary = path.join(temporaryRoot, `${process.pid}-${randomUUID()}.json`);
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  renameDurably(temporary, target);
}

function removeFileDurably(target: string): void {
  try {
    fs.unlinkSync(target);
    fsyncParent(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function copyTree(entries: TreeEntry[], destination: string): void {
  fs.mkdirSync(destination, { recursive: false });
  for (const entry of entries) {
    const target = path.join(destination, ...entry.path.split('/'));
    if (entry.type === 'directory') {
      fs.mkdirSync(target);
    } else {
      const descriptor = fs.openSync(target, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, entry.content ?? Buffer.alloc(0));
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    }
  }
  const directories = entries
    .filter((entry) => entry.type === 'directory')
    .sort((a, b) => b.path.split('/').length - a.path.split('/').length);
  for (const directory of directories) fsyncPath(path.join(destination, ...directory.path.split('/')));
  fsyncPath(destination);
  fsyncParent(destination);
}

function exists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function requirePlainObject(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyncConflict(code, 'Invalid state object');
  return value as Record<string, unknown>;
}

function validateInventory(value: unknown): CleanupEntry[] {
  if (!Array.isArray(value)) throw new SyncConflict('corrupt_skill_state', 'Inventory is not an array');
  const result: CleanupEntry[] = [];
  const seen = new Set<string>();
  let previousPath: string | undefined;
  for (const raw of value) {
    const entry = requirePlainObject(raw, 'corrupt_skill_state');
    const keys = Object.keys(entry).sort().join(',');
    if (entry.type === 'directory') {
      if (keys !== 'path,type') throw new SyncConflict('corrupt_skill_state', 'Invalid directory inventory record');
    } else if (entry.type === 'file') {
      if (keys !== 'byteLength,path,sha256,type') throw new SyncConflict('corrupt_skill_state', 'Invalid file inventory record');
      if (!Number.isSafeInteger(entry.byteLength) || (entry.byteLength as number) < 0 || !/^[a-f0-9]{64}$/.test(String(entry.sha256))) {
        throw new SyncConflict('corrupt_skill_state', 'Invalid file inventory metadata');
      }
    } else {
      throw new SyncConflict('corrupt_skill_state', 'Invalid inventory entry type');
    }
    if (typeof entry.path !== 'string') throw new SyncConflict('corrupt_skill_state', 'Invalid inventory path');
    validateRelativePath(entry.path);
    const identity = entry.path.normalize('NFC').toLocaleLowerCase('en-US');
    if (seen.has(identity)) throw new SyncConflict('corrupt_skill_state', 'Duplicate normalized inventory path');
    if (previousPath !== undefined && Buffer.compare(Buffer.from(previousPath), Buffer.from(entry.path)) >= 0) {
      throw new SyncConflict('corrupt_skill_state', 'Inventory is not in canonical path order');
    }
    seen.add(identity);
    previousPath = entry.path;
    result.push(entry as unknown as CleanupEntry);
  }
  return result;
}

function readBaseline(target: string, skillName: string, rootKey: string): Baseline {
  const value = requirePlainObject(JSON.parse(fs.readFileSync(target, 'utf8')), 'corrupt_skill_state');
  const allowed = ['inventory', 'inventoryDigest', 'rootKey', 'schemaVersion', 'skillName', 'targetDigest'];
  if (Object.keys(value).sort().join(',') !== allowed.join(',')) throw new SyncConflict('corrupt_skill_state', 'Unknown baseline fields');
  const inventory = validateInventory(value.inventory);
  if (
    value.schemaVersion !== 1 || value.skillName !== skillName || value.rootKey !== rootKey ||
    !/^[a-f0-9]{64}$/.test(String(value.targetDigest)) ||
    !/^[a-f0-9]{64}$/.test(String(value.inventoryDigest)) ||
    inventoryDigest(inventory) !== value.inventoryDigest
  ) throw new SyncConflict('corrupt_skill_state', 'Invalid skill baseline');
  return { ...(value as unknown as Baseline), inventory };
}

function readPending(target: string, skillName: string, rootKey: string): Pending {
  const value = requirePlainObject(JSON.parse(fs.readFileSync(target, 'utf8')), 'corrupt_skill_state');
  const operation = String(value.operation) as Operation;
  const phase = String(value.phase) as Phase;
  const phasesByOperation: Record<Operation, Phase[]> = {
    install: ['PREPARED', 'NEW_INSTALLED', 'BASELINE_COMMITTED', 'CLEANUP_STARTED', 'CLEANUP_COMPLETE'],
    update: ['PREPARED', 'OLD_MOVED', 'NEW_INSTALLED', 'BASELINE_COMMITTED', 'CLEANUP_STARTED', 'CLEANUP_COMPLETE'],
    remove: ['PREPARED', 'OLD_MOVED', 'BASELINE_COMMITTED', 'CLEANUP_STARTED', 'CLEANUP_COMPLETE'],
    migrate: ['PREPARED', 'OLD_MOVED', 'NEW_INSTALLED', 'BASELINE_COMMITTED', 'CLEANUP_STARTED', 'CLEANUP_COMPLETE'],
  };
  if (
    value.schemaVersion !== 1 || value.skillName !== skillName || value.rootKey !== rootKey ||
    typeof value.operationId !== 'string' ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/.test(value.operationId) ||
    !Object.hasOwn(phasesByOperation, operation) ||
    !phasesByOperation[operation].includes(phase)
  ) {
    throw new SyncConflict('corrupt_skill_state', 'Invalid pending state');
  }

  const core = ['operation', 'operationId', 'phase', 'rootKey', 'schemaVersion', 'skillName'];
  const newFields = ['newDigest', 'newInventory', 'newInventoryDigest'];
  const oldFields = ['cleanupGeneration', 'cleanupInventory', 'cleanupInventoryDigest', 'oldDigest', 'oldInventory', 'oldInventoryDigest'];
  const expectedFields = [
    ...core,
    ...(operation === 'remove' ? [] : newFields),
    ...(operation === 'update' || operation === 'remove' ? oldFields : []),
    ...(operation === 'migrate' ? ['legacyLink', 'legacySource'] : []),
  ].sort();
  if (Object.keys(value).sort().join(',') !== expectedFields.join(',')) {
    throw new SyncConflict('corrupt_skill_state', 'Pending fields do not match operation schema');
  }

  const digest = (field: string): string => {
    const candidate = value[field];
    if (!/^[a-f0-9]{64}$/.test(String(candidate))) {
      throw new SyncConflict('corrupt_skill_state', `Invalid pending ${field}`);
    }
    return candidate as string;
  };
  if (operation !== 'remove') {
    const inventory = validateInventory(value.newInventory);
    value.newInventory = inventory;
    if (inventoryDigest(inventory) !== digest('newInventoryDigest')) {
      throw new SyncConflict('corrupt_skill_state', 'New inventory digest mismatch');
    }
    digest('newDigest');
  }
  if (operation === 'update' || operation === 'remove') {
    const oldInventory = validateInventory(value.oldInventory);
    const cleanupInventory = validateInventory(value.cleanupInventory);
    value.oldInventory = oldInventory;
    value.cleanupInventory = cleanupInventory;
    if (
      inventoryDigest(oldInventory) !== digest('oldInventoryDigest') ||
      inventoryDigest(cleanupInventory) !== digest('cleanupInventoryDigest') ||
      oldInventory.length !== cleanupInventory.length ||
      oldInventory.some((entry, index) => !sameInventoryEntry(entry, cleanupInventory[index])) ||
      value.cleanupGeneration !== CLEANUP_GENERATION
    ) {
      throw new SyncConflict('corrupt_skill_state', 'Invalid immutable cleanup state');
    }
    digest('oldDigest');
  }
  if (operation === 'migrate') {
    if (
      typeof value.legacySource !== 'string' || !path.isAbsolute(value.legacySource) ||
      value.legacySource.includes('\0') ||
      typeof value.legacyLink !== 'string' || value.legacyLink.length === 0 ||
      value.legacyLink.includes('\0')
    ) {
      throw new SyncConflict('corrupt_skill_state', 'Invalid legacy link state');
    }
  }
  return value as unknown as Pending;
}

function inspectDigest(target: string): { digest: string; inventory: CleanupEntry[]; inventoryDigest: string } {
  const entries = inspectTree(target);
  const inventory = cleanupEntries(entries);
  return { digest: treeDigest(entries), inventory, inventoryDigest: inventoryDigest(inventory) };
}
function sameInventoryEntry(left: CleanupEntry, right: CleanupEntry): boolean {
  return left.path === right.path &&
    left.type === right.type &&
    (left.type === 'directory' ||
      (left.byteLength === right.byteLength && left.sha256 === right.sha256));
}


function assertExactInventory(root: string, expected: CleanupEntry[], allowMissing: boolean): CleanupEntry[] {
  if (!exists(root)) {
    if (allowMissing) return [];
    throw new SyncConflict('cleanup_survivor_conflict', 'Expected cleanup tree is missing');
  }
  const actual = cleanupEntries(inspectTree(root));
  const expectedByPath = new Map(expected.map((entry) => [entry.path, entry]));
  for (const entry of actual) {
    const prior = expectedByPath.get(entry.path);
    if (!prior || !sameInventoryEntry(prior, entry)) {
      throw new SyncConflict('cleanup_survivor_conflict', `Cleanup survivor changed: ${entry.path}`);
    }
  }
  if (!allowMissing && actual.length !== expected.length) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Cleanup tree does not match its immutable inventory');
  }
  return actual;
}

function deleteInventorySubset(root: string, inventory: CleanupEntry[]): void {
  const survivors = assertExactInventory(root, inventory, true);
  for (const entry of [...survivors].filter((item) => item.type === 'file').reverse()) {
    const target = path.join(root, ...entry.path.split('/'));
    const current = fs.readFileSync(target);
    if (current.length !== entry.byteLength || hash(current) !== entry.sha256) {
      throw new SyncConflict('cleanup_survivor_conflict', `Cleanup file changed: ${entry.path}`);
    }
    fs.unlinkSync(target);
    fsyncParent(target);
  }
  const directories = survivors
    .filter((item) => item.type === 'directory')
    .sort((a, b) => b.path.split('/').length - a.path.split('/').length || Buffer.compare(Buffer.from(b.path), Buffer.from(a.path)));
  for (const entry of directories) {
    const target = path.join(root, ...entry.path.split('/'));
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SyncConflict('cleanup_survivor_conflict', `Cleanup directory changed: ${entry.path}`);
    fs.rmdirSync(target);
    fsyncParent(target);
  }
  fs.rmdirSync(root);
  fsyncParent(root);
}

function validateFinal(target: string, pending: Pending): void {
  if (pending.operation === 'remove') {
    if (exists(target)) throw new SyncConflict('managed_target_conflict', 'Removed skill target reappeared');
    return;
  }
  if (!exists(target) || inspectDigest(target).digest !== pending.newDigest) {
    throw new SyncConflict('managed_target_conflict', 'Installed skill does not match the committed baseline');
  }
}

function advance(pendingPath: string, pending: Pending, phase: Phase, temporaryRoot: string): Pending {
  const next = { ...pending, phase };
  atomicJson(pendingPath, next, temporaryRoot);
  return next;
}

function validateMovedOld(old: string, target: string, pending: Pending): void {
  if (pending.operation === 'migrate') {
    const stat = fs.lstatSync(old);
    const rawLink = stat.isSymbolicLink() ? fs.readlinkSync(old) : null;
    let resolved: string | null = null;
    if (rawLink !== null && rawLink === pending.legacyLink) {
      try {
        resolved = fs.realpathSync(path.resolve(path.dirname(target), rawLink));
      } catch {
        resolved = null;
      }
    }
    if (!stat.isSymbolicLink() || rawLink !== pending.legacyLink || resolved !== pending.legacySource) {
      throw new SyncConflict('cleanup_survivor_conflict', 'Legacy link backup changed');
    }
    return;
  }
  if (!pending.oldInventory || !pending.oldDigest || !pending.oldInventoryDigest) {
    throw new SyncConflict('corrupt_skill_state', 'Old baseline is incomplete');
  }
  const inspected = inspectDigest(old);
  if (
    inspected.digest !== pending.oldDigest ||
    inspected.inventoryDigest !== pending.oldInventoryDigest
  ) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Moved managed skill changed');
  }
  assertExactInventory(old, pending.oldInventory, false);
}

function validateMovedOldOrRestore(old: string, target: string, pending: Pending): void {
  try {
    validateMovedOld(old, target, pending);
  } catch (error) {
    if (!exists(target) && exists(old)) renameDurably(old, target);
    throw error;
  }
}

function recoverPending(params: {
  pendingPath: string;
  stablePath: string;
  target: string;
  workspace: string;
  temporaryRoot: string;
  retirementRoot: string;
  pending: Pending;
}): void {
  let { pending } = params;
  const stage = path.join(params.workspace, 'stage');
  const old = path.join(params.workspace, pending.operation === 'remove' ? 'tombstone' : 'backup');
  const trashRoot = path.join(params.workspace, 'cleanup-trash');
  const trash = path.join(trashRoot, CLEANUP_GENERATION);
  if (path.dirname(trash) !== trashRoot) {
    throw new SyncConflict('corrupt_skill_state', 'Cleanup generation escapes transaction workspace');
  }

  if (pending.phase === 'PREPARED') {
    if (pending.operation === 'install') {
      if (!exists(params.target) && exists(stage)) {
        renameDurably(stage, params.target);
      } else if (!(exists(params.target) && !exists(stage))) {
        throw new SyncConflict('recovery_tuple_conflict', 'Invalid prepared install tuple');
      }
      pending = advance(params.pendingPath, pending, 'NEW_INSTALLED', params.temporaryRoot);
    } else {
      if (exists(params.target) && !exists(old)) {
        renameDurably(params.target, old);
      } else if (!(!exists(params.target) && exists(old))) {
        throw new SyncConflict('recovery_tuple_conflict', 'Invalid prepared replacement tuple');
      }
      validateMovedOldOrRestore(old, params.target, pending);
      pending = advance(params.pendingPath, pending, 'OLD_MOVED', params.temporaryRoot);
    }
  }
  if (pending.phase === 'OLD_MOVED') {
    validateMovedOldOrRestore(old, params.target, pending);
    if (pending.operation === 'remove') {
      pending = advance(params.pendingPath, pending, 'BASELINE_COMMITTED', params.temporaryRoot);
    } else {
      if (!exists(params.target) && exists(stage)) {
        renameDurably(stage, params.target);
      } else if (!(exists(params.target) && !exists(stage))) {
        throw new SyncConflict('recovery_tuple_conflict', 'Invalid old-moved tuple');
      }
      validateFinal(params.target, pending);
      pending = advance(params.pendingPath, pending, 'NEW_INSTALLED', params.temporaryRoot);
    }
  }
  if (pending.phase === 'NEW_INSTALLED') {
    validateFinal(params.target, pending);
    pending = advance(params.pendingPath, pending, 'BASELINE_COMMITTED', params.temporaryRoot);
  }
  if (pending.phase === 'BASELINE_COMMITTED') {
    validateFinal(params.target, pending);
    if (exists(old)) {
      if (pending.operation === 'migrate') {
        validateMovedOld(old, params.target, pending);
        fs.unlinkSync(old);
        fsyncParent(old);
        pending = advance(params.pendingPath, pending, 'CLEANUP_STARTED', params.temporaryRoot);
      } else {
        validateMovedOld(old, params.target, pending);
        fs.mkdirSync(trashRoot, { recursive: true });
        renameDurably(old, trash);
        pending = advance(params.pendingPath, pending, 'CLEANUP_STARTED', params.temporaryRoot);
      }
    } else if (
      (pending.operation === 'update' || pending.operation === 'remove') &&
      exists(trash)
    ) {
      assertExactInventory(trash, pending.cleanupInventory ?? [], false);
      pending = advance(params.pendingPath, pending, 'CLEANUP_STARTED', params.temporaryRoot);
    } else if (pending.operation === 'install' || pending.operation === 'migrate') {
      pending = advance(params.pendingPath, pending, 'CLEANUP_STARTED', params.temporaryRoot);
    } else {
      throw new SyncConflict('recovery_tuple_conflict', 'Committed cleanup source is missing');
    }
  }
  if (pending.phase === 'CLEANUP_STARTED') {
    validateFinal(params.target, pending);
    if (exists(trash)) {
      if (!pending.cleanupInventory || inventoryDigest(pending.cleanupInventory) !== pending.cleanupInventoryDigest) {
        throw new SyncConflict('corrupt_skill_state', 'Cleanup inventory is missing or corrupt');
      }
      deleteInventorySubset(trash, pending.cleanupInventory);
    }
    validateFinal(params.target, pending);
    pending = advance(params.pendingPath, pending, 'CLEANUP_COMPLETE', params.temporaryRoot);
  }
  if (pending.phase === 'CLEANUP_COMPLETE') {
    validateFinal(params.target, pending);
    if (pending.operation === 'remove') {
      cleanupTransactionWorkspace(params.workspace, pending);
      retireCompletedRemoval(
        path.dirname(params.pendingPath),
        params.retirementRoot,
        pending.skillName,
        pending.rootKey,
      );
    } else {
      if (!pending.newInventory || !pending.newDigest || !pending.newInventoryDigest) {
        throw new SyncConflict('corrupt_skill_state', 'New baseline is incomplete');
      }
      const baseline: Baseline = {
        schemaVersion: 1,
        skillName: pending.skillName,
        rootKey: pending.rootKey,
        targetDigest: pending.newDigest,
        inventoryDigest: pending.newInventoryDigest,
        inventory: pending.newInventory,
      };
      atomicJson(params.stablePath, baseline, params.temporaryRoot);
      cleanupTransactionWorkspace(params.workspace, pending);
      removeFileDurably(params.pendingPath);
    }
  }
}

function cleanupTransactionWorkspace(workspace: string, pending: Pending): void {
  if (!exists(workspace)) return;
  const stat = fs.lstatSync(workspace);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Transaction workspace changed');
  }
  const entries = fs.readdirSync(workspace);
  if (
    entries.length === 1 &&
    entries[0] === 'cleanup-trash' &&
    (pending.operation === 'update' || pending.operation === 'remove')
  ) {
    const cleanupRoot = path.join(workspace, 'cleanup-trash');
    const cleanupStat = fs.lstatSync(cleanupRoot);
    if (!cleanupStat.isDirectory() || cleanupStat.isSymbolicLink() || fs.readdirSync(cleanupRoot).length !== 0) {
      throw new SyncConflict('cleanup_survivor_conflict', 'Transaction cleanup workspace has unexpected survivors');
    }
    fs.rmdirSync(cleanupRoot);
    fsyncParent(cleanupRoot);
    entries.pop();
  }
  if (entries.length !== 0) {
    throw new SyncConflict('cleanup_survivor_conflict', `Transaction workspace has unexpected survivor: ${entries[0]}`);
  }
  fs.rmdirSync(workspace);
  fsyncParent(workspace);
}

function finishRetiredRemoval(retiredPath: string, skillName: string, rootKey: string): void {
  const stat = fs.lstatSync(retiredPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SyncConflict('corrupt_skill_state', `Invalid retired removal state: ${retiredPath}`);
  }
  let entries = fs.readdirSync(retiredPath).sort();
  if (entries.length === 0) {
    fs.rmdirSync(retiredPath);
    fsyncParent(retiredPath);
    return;
  }
  if (entries.some((entry) => entry !== 'pending.json' && entry !== 'stable.json')) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Retired removal state has unexpected survivors');
  }
  const pendingPath = path.join(retiredPath, 'pending.json');
  if (!entries.includes('pending.json')) {
    throw new SyncConflict('corrupt_skill_state', 'Retired removal journal is missing');
  }
  const pending = readPending(pendingPath, skillName, rootKey);
  if (pending.operation !== 'remove' || pending.phase !== 'CLEANUP_COMPLETE') {
    throw new SyncConflict('corrupt_skill_state', 'Retired removal journal is not complete');
  }
  const stablePath = path.join(retiredPath, 'stable.json');
  if (entries.includes('stable.json')) {
    readBaseline(stablePath, skillName, rootKey);
    removeFileDurably(stablePath);
  }
  entries = fs.readdirSync(retiredPath).sort();
  if (entries.length !== 1 || entries[0] !== 'pending.json') {
    throw new SyncConflict('cleanup_survivor_conflict', 'Retired removal state changed during cleanup');
  }
  removeFileDurably(pendingPath);
  entries = fs.readdirSync(retiredPath);
  if (entries.length !== 0) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Retired removal state changed during cleanup');
  }
  fs.rmdirSync(retiredPath);
  fsyncParent(retiredPath);
}

function retireCompletedRemoval(
  manifestRoot: string,
  retirementRoot: string,
  skillName: string,
  rootKey: string,
): void {
  fs.mkdirSync(retirementRoot, { recursive: true });
  const rootStat = fs.lstatSync(retirementRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new SyncConflict('corrupt_skill_state', 'Removal retirement root is not a real directory');
  }
  const retiredPath = path.join(retirementRoot, path.basename(manifestRoot));
  if (exists(retiredPath)) {
    throw new SyncConflict('cleanup_survivor_conflict', 'Removal retirement state already exists');
  }
  renameDurably(manifestRoot, retiredPath);
  finishRetiredRemoval(retiredPath, skillName, rootKey);
}

function validLockOwner(value: Record<string, unknown>): value is Record<string, unknown> & {
  host: string;
  operation: string;
  pid: number;
  timestamp: string;
} {
  return Object.keys(value).sort().join(',') === 'host,operation,pid,processStart,timestamp' &&
    typeof value.host === 'string' &&
    typeof value.operation === 'string' &&
    typeof value.processStart === 'string' &&
    typeof value.timestamp === 'string' &&
    Number.isSafeInteger(value.pid) &&
    Number(value.pid) > 0;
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
  let state = `unsupported:${stat.mode}:${stat.mtimeMs}`;
  let modifiedAt = stat.mtimeMs;
  let owner: Record<string, unknown> | undefined;
  try {
    const ownerPath = stat.isDirectory() && !stat.isSymbolicLink()
      ? path.join(lockPath, 'owner.json')
      : lockPath;
    const ownerStat = fs.lstatSync(ownerPath);
    modifiedAt = Math.max(modifiedAt, ownerStat.mtimeMs);
    if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) {
      state = `unsupported-owner:${ownerStat.dev}:${ownerStat.ino}:${ownerStat.mode}:${ownerStat.mtimeMs}`;
    } else {
      const bytes = fs.readFileSync(ownerPath);
      state = `owner:${ownerStat.dev}:${ownerStat.ino}:${ownerStat.size}:${ownerStat.mtimeMs}:${hash(bytes)}`;
      const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        owner = parsed as Record<string, unknown>;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    state = `${state}:owner-missing-or-invalid`;
  }

  let reclaimable = false;
  if (owner && validLockOwner(owner)) {
    const age = Date.now() - Date.parse(owner.timestamp);
    if (Number.isFinite(age) && age >= LOCK_STALE_MS && owner.host === os.hostname()) {
      try {
        process.kill(owner.pid, 0);
      } catch (error) {
        reclaimable = (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    }
  } else {
    reclaimable = Date.now() - modifiedAt >= LOCK_STALE_MS;
  }
  return { dev: stat.dev, ino: stat.ino, identity, state, reclaimable };
}

function sameLock(left: LockObservation, right: LockObservation): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.state === right.state;
}

function removeInitializedLock(candidate: string): void {
  if (!exists(candidate)) return;
  const stat = fs.lstatSync(candidate);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  const entries = fs.readdirSync(candidate);
  if (entries.length !== 1 || entries[0] !== 'owner.json') return;
  fs.unlinkSync(path.join(candidate, 'owner.json'));
  fs.rmdirSync(candidate);
  fsyncParent(candidate);
}

function quarantineGuard(
  quarantineRoot: string,
  lockPath: string,
  observed: LockObservation,
): string {
  fs.mkdirSync(quarantineRoot, { recursive: true });
  const rootStat = fs.lstatSync(quarantineRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new SyncConflict('skill_lock_busy', 'Skill lock quarantine root is not a real directory');
  }
  const guard = path.join(quarantineRoot, `${path.basename(lockPath)}-stale-${observed.identity}`);
  let guardStat: fs.Stats | undefined;
  try {
    guardStat = fs.lstatSync(guard);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (guardStat) {
    if (!guardStat.isDirectory() || guardStat.isSymbolicLink()) {
      throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine guard: ${guard}`);
    }
    let marker: Record<string, unknown>;
    try {
      marker = requirePlainObject(
        JSON.parse(fs.readFileSync(path.join(guard, 'identity.json'), 'utf8')),
        'skill_lock_busy',
      );
    } catch (error) {
      if (error instanceof SyncConflict) throw error;
      throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine guard: ${guard}`);
    }
    if (
      Object.keys(marker).sort().join(',') !== 'dev,ino,schemaVersion,state' ||
      marker.schemaVersion !== 1 ||
      marker.dev !== observed.dev ||
      marker.ino !== observed.ino ||
      marker.state !== observed.state
    ) {
      throw new SyncConflict('skill_lock_busy', `Skill lock quarantine identity mismatch: ${guard}`);
    }
    return guard;
  }

  const privateGuard = `${guard}.initializing-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(privateGuard, { mode: 0o700 });
  try {
    const markerPath = path.join(privateGuard, 'identity.json');
    const descriptor = fs.openSync(markerPath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify({
        schemaVersion: 1,
        dev: observed.dev,
        ino: observed.ino,
        state: observed.state,
      })}\n`);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fsyncPath(privateGuard);
    fsyncParent(privateGuard);
    try {
      fs.renameSync(privateGuard, guard);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      removeFileDurably(markerPath);
      fs.rmdirSync(privateGuard);
    }
    fsyncParent(guard);
  } catch (error) {
    try {
      removeFileDurably(path.join(privateGuard, 'identity.json'));
      fs.rmdirSync(privateGuard);
    } catch {
      // Preserve the guard initialization failure.
    }
    throw error;
  }
  return quarantineGuard(quarantineRoot, lockPath, observed);
}
function guardMarker(guard: string, filename: string): Record<string, unknown> | null {
  let value: Record<string, unknown>;
  try {
    value = requirePlainObject(
      JSON.parse(fs.readFileSync(path.join(guard, filename), 'utf8')),
      'skill_lock_busy',
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof SyncConflict) throw error;
    throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine marker: ${guard}`);
  }
  if (
    Object.keys(value).sort().join(',') !== 'dev,ino,schemaVersion,state' ||
    value.schemaVersion !== 1 ||
    !Number.isSafeInteger(value.dev) ||
    !Number.isSafeInteger(value.ino) ||
    typeof value.state !== 'string'
  ) {
    throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine marker: ${guard}`);
  }
  return value;
}

function sameGuardMarker(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.state === right.state;
}

function assertQuarantineGuardsReady(quarantineRoot: string, lockPath: string): void {
  if (!exists(quarantineRoot)) return;
  const rootStat = fs.lstatSync(quarantineRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new SyncConflict('skill_lock_busy', 'Skill lock quarantine root is not a real directory');
  }
  const prefix = `${path.basename(lockPath)}-stale-`;
  for (const name of fs.readdirSync(quarantineRoot)) {
    if (!name.startsWith(prefix)) continue;
    const guard = path.join(quarantineRoot, name);
    const stat = fs.lstatSync(guard);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine guard: ${guard}`);
    }
    const identity = guardMarker(guard, 'identity.json');
    const ready = guardMarker(guard, 'ready.json');
    if (identity && ready && sameGuardMarker(identity, ready)) continue;
    if (!identity || ready || observeLock(lockPath)) {
      throw new SyncConflict('skill_lock_busy', `Skill lock quarantine is not ready: ${guard}`);
    }
    const entries = fs.readdirSync(guard).sort();
    if (entries.length !== 2 || entries[0] !== 'identity.json' || entries[1] !== 'lock') {
      throw new SyncConflict('skill_lock_busy', `Skill lock quarantine is not ready: ${guard}`);
    }
    const expectedName = `${prefix}${Number(identity.dev).toString(16)}-${Number(identity.ino).toString(16)}`;
    const movedPath = path.join(guard, 'lock');
    const moved = observeLock(movedPath);
    if (
      name !== expectedName ||
      !moved ||
      moved.dev !== identity.dev ||
      moved.ino !== identity.ino ||
      moved.state !== identity.state
    ) {
      throw new SyncConflict('skill_lock_busy', `Skill lock quarantine is not ready: ${guard}`);
    }
    makeQuarantineReady(guard, movedPath, moved);
  }
}

function makeQuarantineReady(guard: string, movedPath: string, observed: LockObservation): void {
  const movedStat = fs.lstatSync(movedPath);
  if (movedStat.isDirectory() && !movedStat.isSymbolicLink()) {
    const fencePath = path.join(movedPath, '.zigrix-quarantine-fence.json');
    if (!exists(fencePath)) {
      const descriptor = fs.openSync(fencePath, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, `${JSON.stringify({
          schemaVersion: 1,
          dev: observed.dev,
          ino: observed.ino,
          state: observed.state,
        })}\n`);
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    } else {
      let fence: Record<string, unknown>;
      try {
        fence = requirePlainObject(
          JSON.parse(fs.readFileSync(fencePath, 'utf8')),
          'skill_lock_busy',
        );
      } catch (error) {
        if (error instanceof SyncConflict) throw error;
        throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine fence: ${guard}`);
      }
      if (
        Object.keys(fence).sort().join(',') !== 'dev,ino,schemaVersion,state' ||
        fence.schemaVersion !== 1 ||
        fence.dev !== observed.dev || fence.ino !== observed.ino || fence.state !== observed.state
      ) {
        throw new SyncConflict('skill_lock_busy', `Invalid skill lock quarantine fence: ${guard}`);
      }
    }
    fsyncPath(movedPath);
  }
  fsyncPath(guard);
  const readyPath = path.join(guard, 'ready.json');
  if (exists(readyPath)) {
    const identity = guardMarker(guard, 'identity.json');
    const ready = guardMarker(guard, 'ready.json');
    if (!identity || !ready || !sameGuardMarker(identity, ready)) {
      throw new SyncConflict('skill_lock_busy', `Skill lock quarantine is not ready: ${guard}`);
    }
    return;
  }
  atomicJson(readyPath, {
    schemaVersion: 1,
    dev: observed.dev,
    ino: observed.ino,
    state: observed.state,
  }, guard);
  fsyncPath(guard);
}

function quarantineStaleLock(
  lockPath: string,
  quarantineRoot: string,
  observed: LockObservation,
): void {
  const guard = quarantineGuard(quarantineRoot, lockPath, observed);
  const current = observeLock(lockPath);
  if (!current) return;
  if (!observed.reclaimable || !current.reclaimable || !sameLock(observed, current)) {
    throw new SyncConflict('skill_lock_busy', `Skill lock is busy: ${lockPath}`);
  }
  try {
    fs.renameSync(lockPath, path.join(guard, 'lock'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      const after = observeLock(lockPath);
      if (!after || !sameLock(observed, after)) return;
    }
    throw new SyncConflict('skill_lock_busy', `Skill lock is busy: ${lockPath}`);
  }
  const moved = observeLock(path.join(guard, 'lock'));
  if (!moved || !sameLock(observed, moved)) {
    throw new SyncConflict('skill_lock_busy', `Stale skill lock identity changed: ${lockPath}`);
  }
  fsyncPath(guard);
  fsyncParent(lockPath);
  makeQuarantineReady(guard, path.join(guard, 'lock'), observed);
}

function acquireLock(
  lockPath: string,
  operationId: string,
  quarantineRoot: string,
): () => void {
  const lockParent = path.dirname(lockPath);
  fs.mkdirSync(lockParent, { recursive: true });
  const parentStat = fs.lstatSync(lockParent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw new SyncConflict('skill_lock_busy', 'Skill lock root is not a real directory');
  }
  const candidate = `${lockPath}.initializing-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(candidate, { mode: 0o700 });
  const owner = {
    host: os.hostname(),
    pid: process.pid,
    processStart: PROCESS_STARTED_AT,
    operation: operationId,
    timestamp: new Date().toISOString(),
  };
  const ownerPath = path.join(candidate, 'owner.json');
  try {
    const descriptor = fs.openSync(ownerPath, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(owner)}\n`);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fsyncPath(candidate);
    fsyncParent(candidate);
    const initialized = observeLock(candidate);
    if (!initialized) {
      throw new SyncConflict('skill_lock_busy', `Initialized skill lock disappeared: ${lockPath}`);
    }

    let owned: LockObservation | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const observed = observeLock(lockPath);
      if (observed) {
        if (!observed.reclaimable) {
          throw new SyncConflict('skill_lock_busy', `Skill lock is busy: ${lockPath}`);
        }
        quarantineStaleLock(lockPath, quarantineRoot, observed);
        continue;
      }
      assertQuarantineGuardsReady(quarantineRoot, lockPath);
      try {
        fs.renameSync(candidate, lockPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') continue;
        throw error;
      }
      const published = observeLock(lockPath);
      if (!published || !sameLock(published, initialized)) {
        throw new SyncConflict('skill_lock_busy', `Published skill lock identity changed: ${lockPath}`);
      }
      owned = published;
      break;
    }
    if (!owned) throw new SyncConflict('skill_lock_busy', `Skill lock is busy: ${lockPath}`);

    return () => {
      const current = observeLock(lockPath);
      if (!current || !sameLock(owned!, current)) return;
      let currentOwner: Record<string, unknown>;
      try {
        currentOwner = requirePlainObject(
          JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8')),
          'skill_lock_busy',
        );
      } catch {
        return;
      }
      if (!validLockOwner(currentOwner) || currentOwner.operation !== operationId) return;
      const entries = fs.readdirSync(lockPath);
      if (entries.length !== 1 || entries[0] !== 'owner.json') return;
      fs.unlinkSync(path.join(lockPath, 'owner.json'));
      const emptied = fs.lstatSync(lockPath);
      if (emptied.dev !== owned!.dev || emptied.ino !== owned!.ino) return;
      try {
        fs.rmdirSync(lockPath);
        fsyncParent(lockPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      }
    };
  } catch (error) {
    try {
      removeInitializedLock(candidate);
    } catch {
      // Preserve lock acquisition failure.
    }
    throw error;
  }
}

function normalizedSkillNames(sourceRoot: string): string[] {
  const names = fs.readdirSync(sourceRoot);
  const identities = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    validateSkillName(name);
    const identity = name.normalize('NFC').toLocaleLowerCase('en-US');
    if (identities.has(identity)) throw new SyncConflict('duplicate_skill_name', `Duplicate normalized skill name: ${name}`);
    identities.add(identity);
    const source = path.join(sourceRoot, name);
    const stat = fs.lstatSync(source);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SyncConflict('unsupported_skill_entry', `${name} is not a real skill directory`);
    if (!fs.existsSync(path.join(source, 'SKILL.md'))) continue;
    result.push(name);
  }
  return result.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

function startPending(params: {
  operation: Operation;
  skillName: string;
  rootKey: string;
  sourceEntries?: TreeEntry[];
  baseline?: Baseline;
  target: string;
  pendingPath: string;
  stablePath: string;
  workspace: string;
  temporaryRoot: string;
  retirementRoot: string;
  legacySource?: string;
  legacyLink?: string;
}): void {
  fs.mkdirSync(params.workspace, { recursive: true });
  const inventory = params.sourceEntries ? cleanupEntries(params.sourceEntries) : undefined;
  const requiresOld = params.operation === 'update' || params.operation === 'remove';
  if (
    (params.operation === 'remove' ? params.sourceEntries !== undefined : params.sourceEntries === undefined) ||
    (requiresOld && !params.baseline) ||
    (params.operation === 'migrate' && (!params.legacySource || !params.legacyLink))
  ) {
    throw new SyncConflict('corrupt_skill_state', 'Incomplete transaction inputs');
  }
  const pending: Pending = {
    schemaVersion: 1,
    operationId: path.basename(params.workspace),
    operation: params.operation,
    phase: 'PREPARED',
    skillName: params.skillName,
    rootKey: params.rootKey,
    ...(inventory
      ? {
          newDigest: treeDigest(params.sourceEntries!),
          newInventory: inventory,
          newInventoryDigest: inventoryDigest(inventory),
        }
      : {}),
    ...(requiresOld
      ? {
          oldDigest: params.baseline!.targetDigest,
          oldInventory: params.baseline!.inventory,
          oldInventoryDigest: params.baseline!.inventoryDigest,
          cleanupInventory: params.baseline!.inventory,
          cleanupInventoryDigest: params.baseline!.inventoryDigest,
          cleanupGeneration: CLEANUP_GENERATION,
        }
      : {}),
    ...(params.operation === 'migrate'
      ? { legacySource: params.legacySource, legacyLink: params.legacyLink }
      : {}),
  };
  if (params.sourceEntries) copyTree(params.sourceEntries, path.join(params.workspace, 'stage'));
  atomicJson(params.pendingPath, pending, params.temporaryRoot);
  recoverPending({ ...params, pending });
}

function stateDirectoryForSkill(skillName: string): string {
  validateSkillName(skillName);
  return `${STATE_DIRECTORY_PREFIX}${Buffer.from(skillName, 'utf8').toString('base64url')}`;
}

function skillFromStateDirectory(directory: string): string {
  if (!directory.startsWith(STATE_DIRECTORY_PREFIX)) {
    throw new SyncConflict('corrupt_skill_state', `Unexpected skill state directory: ${directory}`);
  }
  const encoded = directory.slice(STATE_DIRECTORY_PREFIX.length);
  const skillName = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!encoded || stateDirectoryForSkill(skillName) !== directory) {
    throw new SyncConflict('corrupt_skill_state', `Invalid skill state directory: ${directory}`);
  }
  return skillName;
}

function canonicalProspective(target: string): string {
  const suffix: string[] = [];
  let cursor = path.resolve(target);
  while (!exists(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new SyncConflict('invalid_sync_path', `No existing ancestor for ${target}`);
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...suffix);
}

function assertMutableRootKind(target: string, label: string): void {
  if (!exists(target)) return;
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new SyncConflict('invalid_sync_path', `${label} must be a real directory`);
  }
}

function assertSkillsRootKind(target: string): void {
  if (!exists(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    throw new SyncConflict('invalid_sync_path', 'Skills root must be a real directory');
  }
  if (!stat.isDirectory()) {
    throw new Error('Skills root must be a real directory');
  }
}

function rootsOverlap(left: string, right: string): boolean {
  const relative = path.relative(left, right);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function assertPairwiseDisjoint(roots: Array<[string, string]>): void {
  for (let left = 0; left < roots.length; left++) {
    for (let right = left + 1; right < roots.length; right++) {
      if (rootsOverlap(roots[left][1], roots[right][1]) || rootsOverlap(roots[right][1], roots[left][1])) {
        throw new SyncConflict(
          'invalid_sync_path',
          `${roots[left][0]} and ${roots[right][0]} must be canonically disjoint`,
        );
      }
    }
  }
}
function synchronizeOne(params: {
  skillName: string;
  sourceRoot: string;
  skillsRoot: string;
  rootKey: string;
  manifestsDir: string;
  locksDir: string;
  temporaryRoot: string;
  retirementRoot: string;
  quarantineRoot: string;
  transactionRoot: string;
  present: boolean;
}): SkillSyncOutcome {
  const operationId = randomUUID();
  const stateDirectory = stateDirectoryForSkill(params.skillName);
  const release = acquireLock(
    path.join(params.locksDir, `${stateDirectory}.lock`),
    operationId,
    params.quarantineRoot,
  );
  try {
    const target = path.resolve(params.skillsRoot, params.skillName);
    if (path.dirname(target) !== params.skillsRoot) {
      throw new SyncConflict('invalid_skill_path', 'Skill target escapes skills root');
    }
    const manifestRoot = path.join(params.manifestsDir, stateDirectory);
    const stablePath = path.join(manifestRoot, 'stable.json');
    const pendingPath = path.join(manifestRoot, 'pending.json');
    const retiredPath = path.join(params.retirementRoot, stateDirectory);
    let recovered = false;
    if (exists(retiredPath)) {
      finishRetiredRemoval(retiredPath, params.skillName, params.rootKey);
      recovered = true;
    }
    if (exists(pendingPath)) {
      const pending = readPending(pendingPath, params.skillName, params.rootKey);
      const workspace = path.join(params.transactionRoot, stateDirectory, pending.operationId);
      recoverPending({
        pendingPath,
        stablePath,
        target,
        workspace,
        temporaryRoot: params.temporaryRoot,
        retirementRoot: params.retirementRoot,
        pending,
      });
      recovered = true;
    }

    const baseline = exists(stablePath)
      ? readBaseline(stablePath, params.skillName, params.rootKey)
      : undefined;
    if (!params.present) {
      if (!baseline) {
        return recovered
          ? {
              skill: params.skillName,
              status: 'synchronized',
              action: 'recovered',
              resultingState: 'absent',
            }
          : { skill: params.skillName, status: 'unchanged', resultingState: 'absent' };
      }
      if (!exists(target) || inspectDigest(target).digest !== baseline.targetDigest) {
        throw new SyncConflict('managed_target_conflict', 'Managed skill drifted before removal');
      }
      const workspace = path.join(params.transactionRoot, stateDirectory, operationId);
      startPending({
        operation: 'remove',
        skillName: params.skillName,
        rootKey: params.rootKey,
        baseline,
        target,
        pendingPath,
        stablePath,
        workspace,
        temporaryRoot: params.temporaryRoot,
        retirementRoot: params.retirementRoot,
      });
      return { skill: params.skillName, status: 'synchronized', action: 'remove', resultingState: 'absent' };
    }

    const source = path.join(params.sourceRoot, params.skillName);
    const sourceEntries = inspectTree(source);
    const sourceDigest = treeDigest(sourceEntries);
    if (baseline) {
      if (!exists(target) || inspectDigest(target).digest !== baseline.targetDigest) {
        throw new SyncConflict('managed_target_conflict', 'Managed skill has local drift');
      }
      if (baseline.targetDigest === sourceDigest) {
        return recovered
          ? {
              skill: params.skillName,
              status: 'synchronized',
              action: 'recovered',
              resultingState: 'present',
            }
          : { skill: params.skillName, status: 'unchanged', resultingState: 'present' };
      }
      const workspace = path.join(params.transactionRoot, stateDirectory, operationId);
      startPending({
        operation: 'update',
        skillName: params.skillName,
        rootKey: params.rootKey,
        sourceEntries,
        baseline,
        target,
        pendingPath,
        stablePath,
        workspace,
        temporaryRoot: params.temporaryRoot,
        retirementRoot: params.retirementRoot,
      });
      return { skill: params.skillName, status: 'synchronized', action: 'update', resultingState: 'present' };
    }

    if (exists(target)) {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) {
        const legacyLink = fs.readlinkSync(target);
        let resolved: string;
        try {
          resolved = fs.realpathSync(path.resolve(path.dirname(target), legacyLink));
        } catch {
          throw new SyncConflict('foreign_skill_link', 'Broken skill link is not owned by Zigrix');
        }
        if (resolved !== fs.realpathSync(source)) {
          throw new SyncConflict('foreign_skill_link', 'Foreign skill link is not owned by Zigrix');
        }
        const workspace = path.join(params.transactionRoot, stateDirectory, operationId);
        startPending({
          operation: 'migrate',
          skillName: params.skillName,
          rootKey: params.rootKey,
          sourceEntries,
          target,
          pendingPath,
          stablePath,
          workspace,
          temporaryRoot: params.temporaryRoot,
          retirementRoot: params.retirementRoot,
          legacySource: resolved,
          legacyLink,
        });
        return { skill: params.skillName, status: 'synchronized', action: 'migrate', resultingState: 'present' };
      }
      if (!stat.isDirectory() || inspectDigest(target).digest !== sourceDigest) {
        throw new SyncConflict('unowned_skill_conflict', 'Unowned skill differs from the bundled skill');
      }
      const inventory = cleanupEntries(sourceEntries);
      atomicJson(stablePath, {
        schemaVersion: 1,
        skillName: params.skillName,
        rootKey: params.rootKey,
        targetDigest: sourceDigest,
        inventoryDigest: inventoryDigest(inventory),
        inventory,
      } satisfies Baseline, params.temporaryRoot);
      return { skill: params.skillName, status: 'synchronized', action: 'adopt', resultingState: 'present' };
    }

    const workspace = path.join(params.transactionRoot, stateDirectory, operationId);
    startPending({
      operation: 'install',
      skillName: params.skillName,
      rootKey: params.rootKey,
      sourceEntries,
      target,
      pendingPath,
      stablePath,
      workspace,
      temporaryRoot: params.temporaryRoot,
      retirementRoot: params.retirementRoot,
    });
    return { skill: params.skillName, status: 'synchronized', action: 'fresh', resultingState: 'present' };
  } finally {
    release();
  }
}

export function synchronizeSkills(options: SynchronizeSkillsOptions): SkillSynchronizationResult {
  const outcomes: SkillSyncOutcome[] = [];
  try {
    readOpenClawSupportManifest();
    for (const [label, value] of Object.entries(options)) {
      if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
        throw new SyncConflict('invalid_sync_path', `Invalid ${label}`);
      }
    }

    const requestedSource = path.resolve(options.skillsSource);
    const sourceInputStat = fs.lstatSync(requestedSource);
    if (!sourceInputStat.isDirectory() || sourceInputStat.isSymbolicLink()) {
      throw new SyncConflict('invalid_sync_path', 'Skills source must be a real directory');
    }
    const sourceRoot = fs.realpathSync(requestedSource);
    const requestedSkillsRoot = path.resolve(options.skillsRoot);
    assertSkillsRootKind(requestedSkillsRoot);
    const skillsRoot = canonicalProspective(requestedSkillsRoot);
    const rootBytes = Buffer.from(skillsRoot, 'utf8');
    const rootKey = hash(Buffer.concat([u32(rootBytes.length), rootBytes]));
    const stateRoot = canonicalProspective(
      path.join(path.resolve(options.baseDir), 'openclaw-skill-state', rootKey),
    );
    const transactionRoot = canonicalProspective(
      path.join(path.dirname(skillsRoot), '.zigrix-skill-txn', rootKey),
    );

    assertMutableRootKind(stateRoot, 'Skill state root');
    assertMutableRootKind(transactionRoot, 'Skill transaction root');
    assertPairwiseDisjoint([
      ['Skills source', sourceRoot],
      ['Skills root', skillsRoot],
      ['Skill state root', stateRoot],
      ['Skill transaction root', transactionRoot],
    ]);

    const manifestsDir = path.join(stateRoot, 'manifests');
    const retirementRoot = path.join(stateRoot, 'retired-removals');
    const locksDir = path.join(transactionRoot, 'locks');
    const temporaryRoot = path.join(stateRoot, 'temporary');
    const quarantineRoot = path.join(transactionRoot, 'quarantine');
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.mkdirSync(manifestsDir, { recursive: true });
    fs.mkdirSync(retirementRoot, { recursive: true });
    fs.mkdirSync(locksDir, { recursive: true });
    fs.mkdirSync(temporaryRoot, { recursive: true });
    fs.mkdirSync(transactionRoot, { recursive: true });

    const sourceNames = normalizedSkillNames(sourceRoot);
    const names = new Set(sourceNames);
    for (const directory of fs.readdirSync(manifestsDir)) {
      const statePath = path.join(manifestsDir, directory);
      const stat = fs.lstatSync(statePath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new SyncConflict('corrupt_skill_state', `Unexpected manifest entry: ${directory}`);
      }
      const filenames = fs.readdirSync(statePath).sort();
      if (filenames.length === 0) {
        throw new SyncConflict('corrupt_skill_state', `Empty manifest state is not a managed-skill tombstone: ${directory}`);
      }
      if (filenames.some((filename) => filename !== 'pending.json' && filename !== 'stable.json')) {
        throw new SyncConflict('corrupt_skill_state', `Unexpected file in manifest state: ${directory}`);
      }
      names.add(skillFromStateDirectory(directory));
    }
    for (const directory of fs.readdirSync(retirementRoot)) {
      const statePath = path.join(retirementRoot, directory);
      const stat = fs.lstatSync(statePath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new SyncConflict('corrupt_skill_state', `Unexpected retired removal entry: ${directory}`);
      }
      names.add(skillFromStateDirectory(directory));
    }
    if (sourceNames.length === 0 && names.size === 0) {
      throw new SyncConflict(
        'empty_skill_bundle',
        'Skills source contains no synchronizable skills and there are no managed skills to remove',
      );
    }

    for (const skillName of [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      try {
        outcomes.push(synchronizeOne({
          skillName,
          sourceRoot,
          skillsRoot,
          rootKey,
          manifestsDir,
          locksDir,
          temporaryRoot,
          retirementRoot,
          quarantineRoot,
          transactionRoot,
          present: sourceNames.includes(skillName),
        }));
      } catch (error) {
        outcomes.push(error instanceof SyncConflict
          ? { skill: skillName, status: 'conflict', code: error.code, message: error.message }
          : {
              skill: skillName,
              status: 'failed',
              code: 'skill_sync_failed',
              message: error instanceof Error ? error.message : String(error),
            });
      }
    }
  } catch (error) {
    outcomes.push(error instanceof SyncConflict
      ? { skill: '*', status: 'conflict', code: error.code, message: error.message }
      : {
          skill: '*',
          status: 'failed',
          code: 'skill_sync_failed',
          message: error instanceof Error ? error.message : String(error),
        });
  }
  const pick = (status: SkillSyncStatus): string[] =>
    outcomes.filter((item) => item.status === status).map((item) => item.skill);
  const conflicts = pick('conflict');
  const failed = pick('failed');
  const registration = (resultingState: 'present' | 'absent'): string[] =>
    outcomes.flatMap((item) =>
      (item.status === 'synchronized' || item.status === 'unchanged') &&
      item.resultingState === resultingState
        ? [item.skill]
        : []);
  return {
    ok: conflicts.length === 0 && failed.length === 0,
    outcomes,
    synchronized: pick('synchronized'),
    present: registration('present'),
    removed: registration('absent'),
    unchanged: pick('unchanged'),
    conflicts,
    failed,
  };
}
