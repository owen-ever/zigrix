import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import {
  commitCanonicalAuthorityCutover,
  createCanonicalAuthorityMarker,
  readAuthorityMarker,
  rollbackCanonicalAuthority,
  withCanonicalAuthorityFence,
  withAuthorityEpochLock,
  withAuthorityEpochLockReentry,
  type AuthorityMarker,
  type AuthorityEpochLease,
} from '../state/authority.js';
import { nowIso } from '../state/events.js';
import {
  GOAL_SCHEMA_VERSION,
  readGoalRecord,
  validateGoalRecord,
  type GoalRecord,
  type GoalTaskLifecycle,
} from '../state/goals.js';
import { ensureBaseState, resolveGoalPath, type ZigrixPaths } from '../state/paths.js';
import type { ZigrixTask } from '../state/tasks.js';

const TASK_ID_RE = /^(DEV|TEST|TASK)-(\d{8})-(\d{3})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MIGRATION_MANIFEST_VERSION = 1 as const;
const MIGRATION_EPOCH_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let migrationMutationBeforeSpawn: ((context: { parent: string; target: string }) => void) | null = null;

/** @internal Deterministic fault injection for anchored migration mutation tests. */
export function setMigrationMutationTestHook(
  hook: ((context: { parent: string; target: string }) => void) | null,
): void {
  migrationMutationBeforeSpawn = hook;
}

/** @internal Fault injection surface used only by deterministic migration tests. */
type ImportOrchestrationHooks = {
  afterStageDurable?: (context: { epoch: string; manifestPath: string; sourceGeneration: string }) => void;
  beforeAuthorityWrite?: (context: { epoch: string; markerPath: string; goalPath: string; reportPath: string }) => void;
  afterAuthorityCommit?: (context: { epoch: string; markerPath: string; reportPath: string }) => void;
  beforeCanonicalRepeatReturn?: (context: { epoch: string; sourceGeneration: string; authorityGeneration: number }) => void;
};

export type ImportReport = {
  ok: boolean;
  action: 'migrate.import-orchestration';
  fromDir: string;
  destinationBaseDir: string;
  importedTaskIds: string[];
  synthesizedMetaTasks: string[];
  skippedTaskIds: string[];
  counts: { source: Record<string, number>; imported: Record<string, number> };
  parity: {
    tasks: boolean;
    evidenceDirs: boolean;
    evidenceFiles: boolean;
    mergedFiles: boolean;
    prompts: boolean;
    events: boolean;
    statusBuckets: boolean;
    activeTasks: boolean;
  };
  stateCheck: Record<string, unknown>;
  warnings: string[];
  reportPath: string;
  epoch: string;
  sourceGeneration: string;
  cutover: {
    authority: 'goal-v1';
    authorityGeneration: number;
    committedGeneration: string;
    markerPath: string;
    markerLast: true;
    committedAt: string;
    idempotent: boolean;
  };
  quarantine: { status: 'none'; paths: string[] };
  rollback: { eligible: boolean; businessMutationGeneration: number; boundary: 'pre_business_mutation' | 'rollback_boundary_passed' };
};

type ImportSource = {
  baseDir: string;
  tasksDir: string;
  evidenceDir: string;
  promptsDir: string;
  eventsFile: string;
  indexFile: string;
};
function importSourceFromRoot(baseDir: string): ImportSource {
  return {
    baseDir,
    tasksDir: path.join(baseDir, 'tasks'),
    evidenceDir: path.join(baseDir, 'evidence'),
    promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'),
    indexFile: path.join(baseDir, 'index.json'),
  };
}

type SourceEntry = { sourcePath: string; sourceHash: string; size: number };
type SourceSnapshot = { sourceRoot: string; sourceGeneration: string; entries: SourceEntry[]; contents: Map<string, Buffer> };
type ProjectionEntry = { stagePath: string; destinationPath: string; contentHash: string; size: number };
type BusinessEntry = { destinationPath: string; contentHash: string };

type MigrationManifest = {
  schemaVersion: typeof MIGRATION_MANIFEST_VERSION;
  kind: 'orchestration_migration_manifest';
  epoch: string;
  sourceRoot: string;
  sourceGeneration: string;
  createdAt: string;
  predecessorAuthorityGeneration: number;
  predecessorEpoch: string | null;
  goalId: string;
  taskIds: string[];
  synthesizedMetaTasks: string[];
  skippedTaskIds: string[];
  sourceEntries: SourceEntry[];
  projections: ProjectionEntry[];
  businessEntries: BusinessEntry[];
  goalStagePath: string;
  committedGeneration: string;
};

type StagedMigration = { stageDir: string; manifestPath: string; manifestHash: string; manifest: MigrationManifest };
type BufferedProjection = { destinationPath: string; content: Buffer };

type TaskSpecMetadata = {
  title?: string;
  requestedBy?: string;
  createdAt?: string;
  status?: string;
  scale?: string;
  description?: string;
  requiredAgents?: string[];
};

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}
type StageIntent = {
  schemaVersion: 1;
  kind: 'orchestration_migration_intent';
  epoch: string;
  transitionAt: string;
  predecessorAuthorityGeneration: number;
  predecessorEpoch: string | null;
};

function stageIntentPath(stageDir: string): string {
  return path.join(stageDir, 'intent.json');
}

function readStageIntent(stageDir: string): StageIntent {
  const intentPath = stageIntentPath(stageDir);
  const raw = readBufferNoFollow(intentPath, 'migration staged intent');
  const parsed = parseJsonObject(raw, intentPath, sha256(raw));
  expectExactKeys(parsed, ['schemaVersion', 'kind', 'epoch', 'transitionAt', 'predecessorAuthorityGeneration', 'predecessorEpoch'], intentPath);
  if (parsed.schemaVersion !== 1 || parsed.kind !== 'orchestration_migration_intent') {
    throw new Error(`invalid migration staged intent: ${intentPath}`);
  }
  const epoch = expectManifestString(parsed.epoch, `${intentPath}.epoch`);
  const transitionAt = expectManifestString(parsed.transitionAt, `${intentPath}.transitionAt`);
  if (!MIGRATION_EPOCH_RE.test(epoch) || !Number.isFinite(Date.parse(transitionAt))) {
    throw new Error(`invalid migration staged transition identity: ${intentPath}`);
  }
  if (!Number.isSafeInteger(parsed.predecessorAuthorityGeneration) || (parsed.predecessorAuthorityGeneration as number) < 0) {
    throw new Error(`invalid migration staged predecessor generation: ${intentPath}`);
  }
  if (parsed.predecessorEpoch !== null && (typeof parsed.predecessorEpoch !== 'string' || parsed.predecessorEpoch.length === 0)) {
    throw new Error(`invalid migration staged predecessor epoch: ${intentPath}`);
  }
  return {
    schemaVersion: 1,
    kind: 'orchestration_migration_intent',
    epoch,
    transitionAt,
    predecessorAuthorityGeneration: parsed.predecessorAuthorityGeneration as number,
    predecessorEpoch: parsed.predecessorEpoch as string | null,
  };
}
function assertStagePredecessor(staged: StagedMigration, authorityGeneration: number, epoch: string | null): void {
  const intent = readStageIntent(staged.stageDir);
  if (
    intent.predecessorAuthorityGeneration !== staged.manifest.predecessorAuthorityGeneration
    || intent.predecessorEpoch !== staged.manifest.predecessorEpoch
    || staged.manifest.predecessorAuthorityGeneration !== authorityGeneration
    || staged.manifest.predecessorEpoch !== epoch
  ) {
    throw new Error(
      `migration stage predecessor mismatch: expected generation ${authorityGeneration} epoch ${String(epoch)}, observed manifest generation ${staged.manifest.predecessorAuthorityGeneration} epoch ${String(staged.manifest.predecessorEpoch)} and intent generation ${intent.predecessorAuthorityGeneration} epoch ${String(intent.predecessorEpoch)}`,
    );
  }
}

function sourceGeneration(entries: readonly SourceEntry[]): string {
  return sha256(entries.map((entry) => `${entry.sourcePath}\0${entry.sourceHash}\0${entry.size}\n`).join(''));
}

function committedGeneration(entries: readonly (ProjectionEntry | BusinessEntry)[]): string {
  return sha256([...entries]
    .sort((left, right) => left.destinationPath.localeCompare(right.destinationPath))
    .map((entry) => `${entry.destinationPath}\0${entry.contentHash}\n`)
    .join(''));
}

function fsyncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function assertDirectoryNoFollow(directory: string, label: string): void {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${label} must be a real directory: ${directory}`);
}

function hierarchyComponents(target: string, includeLeaf: boolean): string[] {
  const resolved = includeLeaf ? path.resolve(target) : path.dirname(path.resolve(target));
  const parsed = path.parse(resolved);
  const components = [parsed.root];
  let current = parsed.root;
  for (const part of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    components.push(current);
  }
  return components;
}

function assertNoSymlinkHierarchy(target: string, includeLeaf: boolean, label: string): void {
  const components = hierarchyComponents(target, includeLeaf);
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index] as string;
    try {
      const stat = fs.lstatSync(component);
      if (stat.isSymbolicLink()) {
        if (index === 1) continue; // Trust only the platform's top-level namespace alias (for example macOS /var).
        throw new Error(`${label} contains unsupported symlink: ${component}`);
      }
      if (index < components.length - 1 && !stat.isDirectory()) {
        throw new Error(`${label} contains a non-directory component: ${component}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function durableEnsureDirectory(directory: string): void {
  const components = hierarchyComponents(directory, true);
  for (const component of components) {
    try {
      const stat = fs.lstatSync(component);
      if (stat.isSymbolicLink()) {
        if (components.indexOf(component) === 1) continue;
        throw new Error(`migration hierarchy contains a non-directory or symlink: ${component}`);
      }
      if (!stat.isDirectory()) throw new Error(`migration hierarchy contains a non-directory or symlink: ${component}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(component);
      assertNoSymlinkHierarchy(parent, true, 'migration destination hierarchy');
      createDirectoryAnchored(parent, path.basename(component));
    }
  }
}

function verifiedDirectory(directory: string, label: string): { descriptor: number; dev: number; ino: number } {
  assertNoSymlinkHierarchy(directory, true, label);
  const descriptor = fs.openSync(
    directory,
    fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0),
  );
  const metadata = fs.fstatSync(descriptor);
  const observed = fs.lstatSync(directory);
  if (
    !metadata.isDirectory()
    || observed.isSymbolicLink()
    || !observed.isDirectory()
    || metadata.dev !== observed.dev
    || metadata.ino !== observed.ino
  ) {
    fs.closeSync(descriptor);
    throw new Error(`${label} changed during mutation: ${directory}`);
  }
  return { descriptor, dev: metadata.dev, ino: metadata.ino };
}

function assertVerifiedDirectory(directory: string, expected: { dev: number; ino: number }, label: string): void {
  assertNoSymlinkHierarchy(directory, true, label);
  const observed = fs.lstatSync(directory);
  if (observed.isSymbolicLink() || !observed.isDirectory() || observed.dev !== expected.dev || observed.ino !== expected.ino) {
    throw new Error(`${label} changed during mutation: ${directory}`);
  }
}

function readBufferNoFollow(filePath: string, label: string): Buffer {
  assertNoSymlinkHierarchy(filePath, true, label);
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`${label} must be a regular file: ${filePath}`);
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

const ANCHORED_WRITE_HELPER = String.raw`
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const cwd = fs.statSync('.');
if (cwd.dev !== payload.dev || cwd.ino !== payload.ino) throw new Error('anchored cwd identity mismatch');
if (payload.target.includes('/') || payload.temporary.includes('/')) throw new Error('anchored write requires basename operands');
try {
  const existing = fs.lstatSync(payload.target);
  if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('anchored target is not a regular file');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
let descriptor;
try {
  descriptor = fs.openSync(payload.temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  fs.writeFileSync(descriptor, Buffer.from(payload.contents, 'base64'));
  fs.fsyncSync(descriptor);
  fs.closeSync(descriptor);
  descriptor = undefined;
  const rechecked = fs.statSync('.');
  if (rechecked.dev !== payload.dev || rechecked.ino !== payload.ino) throw new Error('anchored cwd changed');
  fs.renameSync(payload.temporary, payload.target);
  const cwdDescriptor = fs.openSync('.', fs.constants.O_RDONLY);
  try { fs.fsyncSync(cwdDescriptor); } finally { fs.closeSync(cwdDescriptor); }
} catch (error) {
  if (descriptor !== undefined) fs.closeSync(descriptor);
  try { fs.unlinkSync(payload.temporary); } catch (cleanup) { if (cleanup.code !== 'ENOENT') throw cleanup; }
  throw error;
}
`;

function runAnchoredWrite(parent: string, verifiedParent: { dev: number; ino: number }, target: string, temporary: string, contents: Buffer): void {
  migrationMutationBeforeSpawn?.({ parent, target });
  const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', ANCHORED_WRITE_HELPER], {
    cwd: parent,
    input: JSON.stringify({
      dev: verifiedParent.dev,
      ino: verifiedParent.ino,
      target,
      temporary,
      contents: contents.toString('base64'),
    }),
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`anchored durable write failed: ${(result.stderr || result.stdout).trim()}`);
}

function writeBufferAtomicDurable(filePath: string, contents: Buffer): void {
  const parent = path.dirname(filePath);
  durableEnsureDirectory(parent);
  assertNoSymlinkHierarchy(parent, true, 'migration destination hierarchy');
  const verifiedParent = verifiedDirectory(parent, 'migration destination hierarchy');
  const target = path.basename(filePath);
  const temporary = `.${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    runAnchoredWrite(parent, verifiedParent, target, temporary, contents);
    assertVerifiedDirectory(parent, verifiedParent, 'migration destination hierarchy');
  } finally {
    fs.closeSync(verifiedParent.descriptor);
  }
}
const ANCHORED_UNLINK_HELPER = String.raw`
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const cwd = fs.statSync('.');
if (cwd.dev !== payload.dev || cwd.ino !== payload.ino) throw new Error('anchored cwd identity mismatch');
if (payload.target.includes('/')) throw new Error('anchored unlink requires a basename');
const entry = fs.lstatSync(payload.target);
if (entry.isSymbolicLink() || !entry.isFile()) throw new Error('anchored unlink target is not a regular file');
fs.unlinkSync(payload.target);
const cwdDescriptor = fs.openSync('.', fs.constants.O_RDONLY);
try { fs.fsyncSync(cwdDescriptor); } finally { fs.closeSync(cwdDescriptor); }
`;

function unlinkAnchoredDurable(filePath: string): void {
  const parent = path.dirname(filePath);
  const verifiedParent = verifiedDirectory(parent, 'migration unlink hierarchy');
  const target = path.basename(filePath);
  try {
    migrationMutationBeforeSpawn?.({ parent, target });
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', ANCHORED_UNLINK_HELPER], {
      cwd: parent,
      input: JSON.stringify({ dev: verifiedParent.dev, ino: verifiedParent.ino, target }),
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`anchored migration unlink failed: ${(result.stderr || result.stdout).trim()}`);
  } finally {
    fs.closeSync(verifiedParent.descriptor);
  }
}
const ANCHORED_MKDIR_HELPER = String.raw`
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const cwd = fs.statSync('.');
if (cwd.dev !== payload.dev || cwd.ino !== payload.ino) throw new Error('anchored cwd identity mismatch');
if (payload.target.includes('/')) throw new Error('anchored mkdir requires a basename');
fs.mkdirSync(payload.target);
const cwdDescriptor = fs.openSync('.', fs.constants.O_RDONLY);
try { fs.fsyncSync(cwdDescriptor); } finally { fs.closeSync(cwdDescriptor); }
`;

function createDirectoryAnchored(parent: string, target: string): void {
  const verifiedParent = verifiedDirectory(parent, 'migration directory creation hierarchy');
  try {
    migrationMutationBeforeSpawn?.({ parent, target });
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', ANCHORED_MKDIR_HELPER], {
      cwd: parent,
      input: JSON.stringify({ dev: verifiedParent.dev, ino: verifiedParent.ino, target }),
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`anchored migration directory creation failed: ${(result.stderr || result.stdout).trim()}`);
  } finally {
    fs.closeSync(verifiedParent.descriptor);
  }
}

function writeJsonDurable(filePath: string, value: unknown): void {
  writeBufferAtomicDurable(filePath, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'));
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function strictOptionalString(record: Record<string, unknown>, key: string, location: string): string | null {
  if (!(key in record)) return null;
  const value = toNonEmptyString(record[key]);
  if (value === null) throw new Error(`invalid present migration metadata at ${location}: ${key} must be a non-empty string`);
  return value;
}

function strictOptionalStringArray(record: Record<string, unknown>, key: string, location: string): string[] | null {
  if (!(key in record)) return null;
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
    throw new Error(`invalid present migration metadata at ${location}: ${key} must be an array of non-empty strings`);
  }
  return value.map((item) => (item as string).trim());
}

function parseJsonObject(contents: Buffer, sourcePath: string, sourceHash: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.toString('utf8')) as unknown;
  } catch (error) {
    throw new Error(`malformed JSON at ${sourcePath} (${sourceHash}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`wrong-shape JSON at ${sourcePath} (${sourceHash}): expected an object`);
  }
  return parsed as Record<string, unknown>;
}

function snapshotJson(snapshot: SourceSnapshot, sourcePath: string): Record<string, unknown> | null {
  const contents = snapshot.contents.get(sourcePath);
  if (contents === undefined) return null;
  return parseJsonObject(contents, sourcePath, sha256(contents));
}

function relativeWithin(baseDir: string, filePath: string, label: string): string {
  const relative = path.relative(baseDir, filePath);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} must be inside migration baseDir`);
  }
  return relative.split(path.sep).join('/');
}

function absoluteWithin(baseDir: string, relativePath: string, label: string): string {
  if (path.isAbsolute(relativePath) || relativePath.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`${label} contains an unsafe relative path`);
  }
  const resolved = path.resolve(baseDir, ...relativePath.split('/'));
  relativeWithin(baseDir, resolved, label);
  return resolved;
}

function collectFiles(baseDir: string): string[] {
  try {
    assertDirectoryNoFollow(baseDir, 'migration hierarchy');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: string[] = [];
  const visit = (directory: string): void => {
    assertDirectoryNoFollow(directory, 'migration hierarchy');
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const fullPath = path.join(directory, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error(`migration hierarchy contains unsupported symlink: ${fullPath}`);
      if (stat.isDirectory()) visit(fullPath);
      else if (stat.isFile()) files.push(fullPath);
      else throw new Error(`migration hierarchy contains unsupported entry: ${fullPath}`);
    }
  };
  visit(baseDir);
  return files;
}

function snapshotSource(sourceRoot: string): SourceSnapshot {
  const contents = new Map<string, Buffer>();
  const entries = collectFiles(sourceRoot)
    .map((filePath) => {
      const sourcePath = relativeWithin(sourceRoot, filePath, 'source entry');
      const content = readBufferNoFollow(filePath, 'migration source');
      contents.set(sourcePath, content);
      return { sourcePath, sourceHash: sha256(content), size: content.byteLength };
    })
    .sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
  return { sourceRoot, sourceGeneration: sourceGeneration(entries), entries, contents };
}

function assertSourceUnchanged(expected: SourceSnapshot): void {
  const current = snapshotSource(expected.sourceRoot);
  if (current.sourceGeneration !== expected.sourceGeneration) {
    throw new Error(`legacy source changed during migration: staged ${expected.sourceGeneration}, observed ${current.sourceGeneration}`);
  }
}

function nearestExistingRealpath(target: string): string {
  let current = path.resolve(target);
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...suffix.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function assertNonOverlapping(left: string, right: string): void {
  const leftResolved = path.resolve(left);
  const rightResolved = path.resolve(right);
  if (leftResolved === rightResolved || leftResolved.startsWith(`${rightResolved}${path.sep}`) || rightResolved.startsWith(`${leftResolved}${path.sep}`)) {
    throw new Error('legacy source and destination must not physically overlap');
  }
}

function validateHierarchyBeforeMutation(paths: ZigrixPaths, fromDir: string): ImportSource {
  const requestedSource = path.resolve(fromDir);
  const sourceStat = fs.lstatSync(requestedSource);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) throw new Error(`legacy orchestration root must be a real directory: ${requestedSource}`);
  assertNoSymlinkHierarchy(requestedSource, true, 'legacy source hierarchy');
  const baseDir = fs.realpathSync(requestedSource);

  const configuredPaths = Object.entries(paths).filter(([, value]) => typeof value === 'string') as Array<[string, string]>;
  const destinationBase = path.resolve(paths.baseDir);
  for (const [name, configuredPath] of configuredPaths) {
    const resolved = path.resolve(configuredPath);
    if (name !== 'baseDir' && resolved !== destinationBase && !resolved.startsWith(`${destinationBase}${path.sep}`)) {
      throw new Error(`configured migration destination ${name} escapes baseDir: ${configuredPath}`);
    }
    assertNoSymlinkHierarchy(resolved, true, `migration destination ${name}`);
  }
  assertNonOverlapping(baseDir, nearestExistingRealpath(destinationBase));

  const source = {
    baseDir,
    tasksDir: path.join(baseDir, 'tasks'),
    evidenceDir: path.join(baseDir, 'evidence'),
    promptsDir: path.join(baseDir, 'prompts'),
    eventsFile: path.join(baseDir, 'tasks.jsonl'),
    indexFile: path.join(baseDir, 'index.json'),
  };
  assertDirectoryNoFollow(source.tasksDir, 'legacy tasks dir');
  const eventsStat = fs.lstatSync(source.eventsFile);
  if (eventsStat.isSymbolicLink() || !eventsStat.isFile()) throw new Error(`legacy tasks.jsonl must be a regular file: ${source.eventsFile}`);
  collectFiles(baseDir);
  return source;
}
function validateExistingDestinationHierarchy(paths: ZigrixPaths): void {
  const destinationBase = path.resolve(paths.baseDir);
  for (const [name, configuredPath] of Object.entries(paths) as Array<[string, string]>) {
    const resolved = path.resolve(configuredPath);
    if (name !== 'baseDir' && resolved !== destinationBase && !resolved.startsWith(`${destinationBase}${path.sep}`)) {
      throw new Error(`configured migration destination ${name} escapes baseDir: ${configuredPath}`);
    }
    assertNoSymlinkHierarchy(resolved, true, `migration destination ${name}`);
  }
}

function durabilizeExistingHierarchy(paths: ZigrixPaths): void {
  const directories = new Set([
    paths.baseDir,
    paths.tasksDir,
    paths.promptsDir,
    paths.evidenceDir,
    paths.runsDir,
    paths.goalsDir,
    paths.dispatchAttemptsDir,
    paths.locksDir,
    paths.quarantineDir,
    paths.snapshotsDir,
  ]);
  for (const directory of directories) {
    durableEnsureDirectory(directory);
    fsyncDirectory(directory);
    fsyncDirectory(path.dirname(directory));
  }
}

function parseTaskSpecMarkdown(raw: string): TaskSpecMetadata {
  const pick = (patterns: RegExp[]): string | undefined => {
    for (const pattern of patterns) {
      const matched = raw.match(pattern);
      if (matched?.[1]) return matched[1].trim();
    }
    return undefined;
  };
  const agents = pick([/^- Required agents:\s*(.+)$/m, /^- \*\*Required Agents:\*\*\s*(.+)$/m]);
  const inScope = raw.match(/### In-Scope\n([\s\S]*?)(?:\n### Out-of-Scope|\n## )/);
  return {
    title: pick([/^- Title:\s*(.+)$/m, /^- \*\*Title:\*\*\s*(.+)$/m, /^#\s+(.+)$/m]),
    requestedBy: pick([/^- Requested by:\s*(.+)$/m]),
    createdAt: pick([/^- Created at \(KST\):\s*(.+)$/m, /^- Created:\s*(.+)$/m]),
    status: pick([/^- Current Status:\s*`?([^`\n]+)`?$/m, /^- Status:\s*`?([^`\n]+)`?$/m]),
    scale: pick([/^- Scale:\s*`?([^`\n]+)`?$/m]),
    description: inScope?.[1]?.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && line !== '-').join(' '),
    requiredAgents: agents?.split(',').map((item) => item.replaceAll('`', '').trim()).filter(Boolean),
  };
}

function parseEvents(snapshot: SourceSnapshot): Array<Record<string, unknown>> {
  const sourcePath = 'tasks.jsonl';
  const contents = snapshot.contents.get(sourcePath);
  if (contents === undefined) throw new Error(`required legacy source entry is absent: ${sourcePath}`);
  const sourceHash = sha256(contents);
  const events: Array<Record<string, unknown>> = [];
  for (const [index, line] of contents.toString('utf8').split(/\r?\n/).entries()) {
    if (line.trim().length === 0) continue;
    events.push(parseJsonObject(Buffer.from(line), `${sourcePath}:${index + 1}`, sourceHash));
  }
  return events;
}

function parseIndex(snapshot: SourceSnapshot): Record<string, unknown> | null {
  const index = snapshotJson(snapshot, 'index.json');
  if (index === null) return null;
  if ('statusBuckets' in index) {
    const buckets = index.statusBuckets;
    if (buckets === null || typeof buckets !== 'object' || Array.isArray(buckets)) {
      throw new Error(`wrong-shape JSON at index.json (${sha256(snapshot.contents.get('index.json') as Buffer)}): statusBuckets must be an object`);
    }
    const indexedTaskIds = new Set<string>();
    for (const [status, ids] of Object.entries(buckets as Record<string, unknown>)) {
      if (!toNonEmptyString(status) || !Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
        throw new Error(`wrong-shape JSON at index.json (${sha256(snapshot.contents.get('index.json') as Buffer)}): invalid status bucket ${status}`);
      }
      for (const taskId of ids as string[]) {
        if (indexedTaskIds.has(taskId)) {
          throw new Error(`wrong-shape JSON at index.json (${sha256(snapshot.contents.get('index.json') as Buffer)}): task ${taskId} occurs in multiple status buckets`);
        }
        indexedTaskIds.add(taskId);
      }
    }
  }
  if ('activeTasks' in index) {
    if (index.activeTasks === null || typeof index.activeTasks !== 'object' || Array.isArray(index.activeTasks)) {
      throw new Error(`wrong-shape JSON at index.json (${sha256(snapshot.contents.get('index.json') as Buffer)}): activeTasks must be an object`);
    }
    for (const [taskId, value] of Object.entries(index.activeTasks as Record<string, unknown>)) {
      if (!toNonEmptyString(taskId) || value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`wrong-shape JSON at index.json (${sha256(snapshot.contents.get('index.json') as Buffer)}): invalid active task ${taskId}`);
      }
      const status = strictOptionalString(value as Record<string, unknown>, 'status', `index.json.activeTasks.${taskId}`);
      const bucketStatus = statusFromIndex(index, taskId);
      if (status !== null && bucketStatus !== null && status.toUpperCase() !== bucketStatus.toUpperCase()) {
        throw new Error(`contradictory legacy sources for ${taskId}: activeTasks status ${status} disagrees with statusBuckets ${bucketStatus}`);
      }
    }
  }
  return index;
}

function collectTaskIds(
  snapshot: SourceSnapshot,
  events: Array<Record<string, unknown>>,
  index: Record<string, unknown> | null,
): { taskIds: string[]; skippedTaskIds: string[] } {
  const supported = new Set<string>();
  const skipped = new Set<string>();
  const consider = (candidate: string | null): void => {
    if (!candidate) return;
    (TASK_ID_RE.test(candidate) ? supported : skipped).add(candidate);
  };
  for (const entry of snapshot.entries) {
    const taskMatch = /^tasks\/(.+?)(?:\.meta\.json|\.json|\.md)$/.exec(entry.sourcePath);
    if (taskMatch) consider(taskMatch[1] ?? null);
    const evidenceMatch = /^evidence\/([^/]+)\//.exec(entry.sourcePath);
    if (evidenceMatch) consider(evidenceMatch[1] ?? null);
  }
  for (const event of events) {
    if ('taskId' in event && typeof event.taskId !== 'string') {
      throw new Error(`wrong-shape JSON at tasks.jsonl (${sha256(snapshot.contents.get('tasks.jsonl') as Buffer)}): taskId must be a string`);
    }
    consider(toNonEmptyString(event.taskId));
  }
  if (index && 'statusBuckets' in index) {
    for (const ids of Object.values(index.statusBuckets as Record<string, string[]>)) {
      for (const taskId of ids) consider(taskId);
    }
  }
  if (index && 'activeTasks' in index) {
    for (const taskId of Object.keys(index.activeTasks as Record<string, unknown>)) consider(taskId);
  }
  return { taskIds: [...supported].sort(), skippedTaskIds: [...skipped].sort() };
}

function latestEventValue(events: Array<Record<string, unknown>>, field: string): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const raw = events[index]?.[field];
    if (raw !== undefined && typeof raw !== 'string') throw new Error(`legacy event ${field} must be a string when present`);
    const value = toNonEmptyString(raw);
    if (value) return value;
  }
  return null;
}

function statusFromIndex(index: Record<string, unknown> | null, taskId: string): string | null {
  if (!index || !('statusBuckets' in index)) return null;
  for (const [status, ids] of Object.entries(index.statusBuckets as Record<string, unknown>)) {
    if ((ids as string[]).includes(taskId)) return status;
  }
  return null;
}
function assertConsistentLegacyValues(
  taskId: string,
  field: string,
  candidates: Array<{ source: string; value: string | null | undefined }>,
  normalize: (value: string) => string = (value) => value,
): void {
  const present = candidates
    .filter((candidate): candidate is { source: string; value: string } => typeof candidate.value === 'string' && candidate.value.trim().length > 0)
    .map((candidate) => ({ source: candidate.source, value: normalize(candidate.value.trim()) }));
  if (new Set(present.map((candidate) => candidate.value)).size > 1) {
    throw new Error(`contradictory legacy sources for ${taskId} ${field}: ${present.map((candidate) => `${candidate.source}=${candidate.value}`).join(', ')}`);
  }
}

function activeTaskStatus(index: Record<string, unknown> | null, taskId: string): string | null {
  if (!index || !('activeTasks' in index)) return null;
  const active = (index.activeTasks as Record<string, unknown>)[taskId];
  if (!active || typeof active !== 'object' || Array.isArray(active)) return null;
  return strictOptionalString(active as Record<string, unknown>, 'status', `index.json.activeTasks.${taskId}`);
}

export function mapLegacyStatusToLifecycle(status: string): GoalTaskLifecycle {
  switch (status.trim().toUpperCase()) {
    case 'OPEN': return 'grandfathered_open';
    case 'IN_PROGRESS': return 'active_unmanaged';
    case 'BLOCKED': return 'blocked';
    case 'DONE_PENDING_REPORT': return 'terminal_pending_report';
    case 'REPORTED': return 'terminal_reported';
    default: throw new Error(`unsupported legacy status: ${status}`);
  }
}

function taskSourceReference(snapshot: SourceSnapshot, taskId: string): SourceEntry {
  for (const candidate of [`tasks/${taskId}.meta.json`, `tasks/${taskId}.json`, `tasks/${taskId}.md`]) {
    const entry = snapshot.entries.find((item) => item.sourcePath === candidate);
    if (entry) return entry;
  }
  const events = snapshot.entries.find((item) => item.sourcePath === 'tasks.jsonl');
  if (!events) throw new Error(`no source artifact for legacy task ${taskId}`);
  return events;
}

function buildTaskProjection(params: {
  taskId: string;
  snapshot: SourceSnapshot;
  events: Array<Record<string, unknown>>;
  index: Record<string, unknown> | null;
}): { task: ZigrixTask; status: string; synthesized: boolean; markdown: Buffer } {
  const metaSourcePath = `tasks/${params.taskId}.meta.json`;
  const jsonSourcePath = `tasks/${params.taskId}.json`;
  const markdownSourcePath = `tasks/${params.taskId}.md`;
  const metaContents = params.snapshot.contents.get(metaSourcePath);
  const jsonContents = params.snapshot.contents.get(jsonSourcePath);
  const metadataSourcePath = metaContents !== undefined ? metaSourcePath : jsonContents !== undefined ? jsonSourcePath : null;
  const parsedMeta = metaContents === undefined ? null : parseJsonObject(metaContents, metaSourcePath, sha256(metaContents));
  const parsedLegacy = jsonContents === undefined ? null : parseJsonObject(jsonContents, jsonSourcePath, sha256(jsonContents));
  const baseMeta = parsedMeta ?? parsedLegacy;
  for (const [candidate, candidatePath] of [[parsedMeta, metaSourcePath], [parsedLegacy, jsonSourcePath]] as const) {
    if (!candidate) continue;
    const embeddedTaskId = strictOptionalString(candidate, 'taskId', candidatePath);
    if (embeddedTaskId !== null && embeddedTaskId !== params.taskId) {
      throw new Error(`invalid present migration metadata at ${candidatePath}: taskId does not match ${params.taskId}`);
    }
  }
  const markdown = params.snapshot.contents.get(markdownSourcePath);
  const parsed = parseTaskSpecMarkdown(markdown?.toString('utf8') ?? '');
  const location = metadataSourcePath ?? markdownSourcePath;
  const eventStatus = latestEventValue(params.events, 'status');
  const indexStatus = statusFromIndex(params.index, params.taskId);
  const activeStatus = activeTaskStatus(params.index, params.taskId);
  const metadataFields = ['status', 'createdAt', 'title', 'scale', 'description', 'requestedBy'] as const;
  for (const field of metadataFields) {
    assertConsistentLegacyValues(
      params.taskId,
      field,
      [
        { source: metaSourcePath, value: parsedMeta ? strictOptionalString(parsedMeta, field, metaSourcePath) : null },
        { source: jsonSourcePath, value: parsedLegacy ? strictOptionalString(parsedLegacy, field, jsonSourcePath) : null },
        { source: markdownSourcePath, value: parsed[field] },
      ],
      field === 'status' ? (value) => value.toUpperCase() : (value) => value,
    );
  }
  assertConsistentLegacyValues(params.taskId, 'projectDir', [
    { source: metaSourcePath, value: parsedMeta ? strictOptionalString(parsedMeta, 'projectDir', metaSourcePath) : null },
    { source: jsonSourcePath, value: parsedLegacy ? strictOptionalString(parsedLegacy, 'projectDir', jsonSourcePath) : null },
  ]);
  const metaAgents = parsedMeta ? strictOptionalStringArray(parsedMeta, 'requiredAgents', metaSourcePath) : null;
  const legacyAgents = parsedLegacy ? strictOptionalStringArray(parsedLegacy, 'requiredAgents', jsonSourcePath) : null;
  assertConsistentLegacyValues(params.taskId, 'requiredAgents', [
    { source: metaSourcePath, value: metaAgents === null ? null : JSON.stringify([...metaAgents].sort()) },
    { source: jsonSourcePath, value: legacyAgents === null ? null : JSON.stringify([...legacyAgents].sort()) },
    { source: markdownSourcePath, value: parsed.requiredAgents === undefined ? null : JSON.stringify([...parsed.requiredAgents].sort()) },
  ]);
  assertConsistentLegacyValues(params.taskId, 'updatedAt', [
    { source: metaSourcePath, value: parsedMeta ? strictOptionalString(parsedMeta, 'updatedAt', metaSourcePath) : null },
    { source: jsonSourcePath, value: parsedLegacy ? strictOptionalString(parsedLegacy, 'updatedAt', jsonSourcePath) : null },
    { source: 'tasks.jsonl', value: latestEventValue(params.events, 'ts') },
  ]);
  assertConsistentLegacyValues(params.taskId, 'status', [
    { source: metadataSourcePath ?? 'metadata', value: baseMeta ? strictOptionalString(baseMeta, 'status', location) : null },
    { source: 'tasks.jsonl', value: eventStatus },
    { source: 'index.json.statusBuckets', value: indexStatus },
    { source: 'index.json.activeTasks', value: activeStatus },
    { source: markdownSourcePath, value: parsed.status },
  ], (value) => value.toUpperCase());

  const status = (baseMeta ? strictOptionalString(baseMeta, 'status', location) : null)
    ?? eventStatus
    ?? indexStatus
    ?? activeStatus
    ?? parsed.status;
  const createdAt = (baseMeta ? strictOptionalString(baseMeta, 'createdAt', location) : null)
    ?? parsed.createdAt
    ?? latestEventValue(params.events, 'ts');
  const title = (baseMeta ? strictOptionalString(baseMeta, 'title', location) : null) ?? parsed.title;
  const scale = (baseMeta ? strictOptionalString(baseMeta, 'scale', location) : null) ?? parsed.scale;
  const description = (baseMeta ? strictOptionalString(baseMeta, 'description', location) : null) ?? parsed.description;
  if (!status || !createdAt || !title || !scale || !description) {
    const sourceRef = taskSourceReference(params.snapshot, params.taskId);
    throw new Error(`legacy task requires migration review before cutover: ${params.taskId} at ${sourceRef.sourcePath} (${sourceRef.sourceHash}); missing ${[
      !status && 'status', !createdAt && 'createdAt', !title && 'title', !scale && 'scale', !description && 'description',
    ].filter(Boolean).join(', ')}`);
  }
  const normalizedStatus = status.toUpperCase();
  mapLegacyStatusToLifecycle(normalizedStatus);
  const updatedAt = (baseMeta ? strictOptionalString(baseMeta, 'updatedAt', location) : null)
    ?? latestEventValue(params.events, 'ts');
  if (!updatedAt) {
    const sourceRef = taskSourceReference(params.snapshot, params.taskId);
    throw new Error(`legacy task requires migration review before cutover: ${params.taskId} at ${sourceRef.sourcePath} (${sourceRef.sourceHash}); missing updatedAt`);
  }
  const requestedBy = baseMeta ? strictOptionalString(baseMeta, 'requestedBy', location) : parsed.requestedBy ?? null;
  const projectDir = baseMeta ? strictOptionalString(baseMeta, 'projectDir', location) : null;
  const metadataAgents = baseMeta ? strictOptionalStringArray(baseMeta, 'requiredAgents', location) : null;
  const task: ZigrixTask = {
    taskId: params.taskId,
    title,
    description,
    scale,
    status: normalizedStatus,
    createdAt,
    updatedAt,
    requiredAgents: [...new Set(metadataAgents ?? parsed.requiredAgents ?? [])].sort(),
    workerSessions: {},
    ...(requestedBy ? { requestedBy } : {}),
    ...(projectDir ? { projectDir } : {}),
  };
  return {
    task,
    status: normalizedStatus,
    synthesized: baseMeta === null,
    markdown: markdown ?? Buffer.from(`# Task Spec\n\n- Task ID: \`${params.taskId}\`\n- Title: ${title}\n- Created: ${createdAt}\n- Status: \`${normalizedStatus}\`\n- Scale: \`${scale}\`\n`, 'utf8'),
  };
}

function addProjection(projections: BufferedProjection[], destinationPath: string, content: Buffer): void {
  const existing = projections.find((entry) => entry.destinationPath === destinationPath);
  if (existing && !existing.content.equals(content)) throw new Error(`conflicting projection destination: ${destinationPath}`);
  if (!existing) projections.push({ destinationPath, content });
}

function buildMigration(params: {
  paths: ZigrixPaths;
  source: ImportSource;
  snapshot: SourceSnapshot;
  epoch: string;
  importedAt: string;
}): { goal: GoalRecord; projections: BufferedProjection[]; synthesizedMetaTasks: string[]; skippedTaskIds: string[]; taskIds: string[] } {
  const sourceEvents = parseEvents(params.snapshot);
  const sourceIndex = parseIndex(params.snapshot);
  const { taskIds, skippedTaskIds } = collectTaskIds(params.snapshot, sourceEvents, sourceIndex);
  if (skippedTaskIds.length > 0) {
    throw new Error(`unsupported legacy task IDs require migration review before cutover: ${skippedTaskIds.join(', ')}`);
  }
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const event of sourceEvents) {
    const taskId = toNonEmptyString(event.taskId);
    if (taskId) grouped.set(taskId, [...(grouped.get(taskId) ?? []), event]);
  }
  const projections: BufferedProjection[] = [];
  const synthesizedMetaTasks: string[] = [];
  const goalId = `legacy-import-${sha256(`${params.source.baseDir}\0${params.snapshot.sourceGeneration}`).slice(0, 32)}`;
  const operation = {
    operationId: `migration-${params.epoch}`,
    goalId,
    allowedOperation: 'create_goal' as const,
    actor: { actorKind: 'administrator' as const, principalId: 'migration-import-orchestration', bindingGeneration: 1 },
    expectedGoalRevision: 0,
    ingressSeq: null,
    submittedAt: params.importedAt,
  };
  const memberships: GoalRecord['taskMemberships'] = [];
  const provenance: GoalRecord['legacyProvenance'] = [];

  for (const taskId of taskIds) {
    const projection = buildTaskProjection({ taskId, snapshot: params.snapshot, events: grouped.get(taskId) ?? [], index: sourceIndex });
    if (projection.synthesized) synthesizedMetaTasks.push(taskId);
    const sourceRef = taskSourceReference(params.snapshot, taskId);
    memberships.push({ taskId, lifecycle: mapLegacyStatusToLifecycle(projection.status), requiredUnitIds: [], addedBy: operation, addedAt: params.importedAt });
    provenance.push({ taskId, sourcePath: sourceRef.sourcePath, sourceHash: sourceRef.sourceHash, legacyStatus: projection.status, importedAt: params.importedAt });
    addProjection(projections, relativeWithin(params.paths.baseDir, path.join(params.paths.tasksDir, `${taskId}.meta.json`), 'task projection'), Buffer.from(`${JSON.stringify(projection.task, null, 2)}\n`));
    addProjection(projections, relativeWithin(params.paths.baseDir, path.join(params.paths.tasksDir, `${taskId}.md`), 'task specification'), projection.markdown);
    for (const [suffix, sourcePath] of [['source-meta', `tasks/${taskId}.meta.json`], ['source-legacy', `tasks/${taskId}.json`]] as const) {
      const contents = params.snapshot.contents.get(sourcePath);
      if (contents !== undefined) addProjection(projections, relativeWithin(params.paths.baseDir, path.join(params.paths.tasksDir, `${taskId}.${suffix}.json`), 'raw task projection'), contents);
    }
  }

  for (const entry of params.snapshot.entries) {
    if (entry.sourcePath.startsWith('evidence/')) {
      const parts = entry.sourcePath.split('/');
      if (!taskIds.includes(parts[1] ?? '') || path.posix.basename(entry.sourcePath) === '_merged.json') continue;
      addProjection(projections, relativeWithin(params.paths.baseDir, path.join(params.paths.evidenceDir, ...parts.slice(1)), 'evidence projection'), params.snapshot.contents.get(entry.sourcePath) as Buffer);
    } else if (entry.sourcePath.startsWith('prompts/')) {
      addProjection(projections, relativeWithin(params.paths.baseDir, path.join(params.paths.promptsDir, ...entry.sourcePath.split('/').slice(1)), 'prompt projection'), params.snapshot.contents.get(entry.sourcePath) as Buffer);
    }
  }
  addProjection(projections, relativeWithin(params.paths.baseDir, params.paths.eventsFile, 'event projection'), params.snapshot.contents.get('tasks.jsonl') as Buffer);
  const indexContents = params.snapshot.contents.get('index.json');
  if (indexContents !== undefined) addProjection(projections, relativeWithin(params.paths.baseDir, params.paths.indexFile, 'index projection'), indexContents);

  const goal: GoalRecord = validateGoalRecord({
    schemaVersion: GOAL_SCHEMA_VERSION,
    kind: 'goal',
    goalId,
    revision: 0,
    status: 'open',
    taskMemberships: memberships,
    dagEdges: [],
    coordinatorBinding: { coordinatorAgentId: null, bindingGeneration: 0, changedBy: operation, changedAt: params.importedAt },
    administratorBindingGeneration: 1,
    approvals: [],
    legacyProvenance: provenance,
    createdAt: params.importedAt,
    updatedAt: params.importedAt,
  });
  return { goal, projections, synthesizedMetaTasks, skippedTaskIds, taskIds };
}

function stagedPath(stageDir: string, category: string, relativePath: string): string {
  return path.join(stageDir, category, ...relativePath.split('/'));
}

type ExpectedStagedMigration = {
  manifest: MigrationManifest;
  projectionContents: Map<string, Buffer>;
  goalBuffer: Buffer;
};

function expectedStagedMigration(params: {
  paths: ZigrixPaths;
  source: ImportSource;
  snapshot: SourceSnapshot;
  epoch: string;
  importedAt: string;
  predecessorAuthorityGeneration: number;
  predecessorEpoch: string | null;
}): ExpectedStagedMigration {
  const built = buildMigration(params);
  const projections: ProjectionEntry[] = built.projections
    .sort((left, right) => left.destinationPath.localeCompare(right.destinationPath))
    .map((entry) => ({
      stagePath: `projection/${entry.destinationPath}`,
      destinationPath: entry.destinationPath,
      contentHash: sha256(entry.content),
      size: entry.content.byteLength,
    }));
  const projectionContents = new Map(built.projections.map((entry) => [
    `projection/${entry.destinationPath}`,
    entry.content,
  ]));
  const goalBuffer = Buffer.from(`${JSON.stringify(built.goal, null, 2)}\n`, 'utf8');
  const goalDestination = relativeWithin(params.paths.baseDir, resolveGoalPath(params.paths, built.goal.goalId), 'goal destination');
  const businessEntries: BusinessEntry[] = [{ destinationPath: goalDestination, contentHash: sha256(goalBuffer) }];
  return {
    projectionContents,
    goalBuffer,
    manifest: {
      schemaVersion: MIGRATION_MANIFEST_VERSION,
      kind: 'orchestration_migration_manifest',
      epoch: params.epoch,
      sourceRoot: params.source.baseDir,
      sourceGeneration: params.snapshot.sourceGeneration,
      createdAt: params.importedAt,
      predecessorAuthorityGeneration: params.predecessorAuthorityGeneration,
      predecessorEpoch: params.predecessorEpoch,
      goalId: built.goal.goalId,
      taskIds: built.taskIds,
      synthesizedMetaTasks: built.synthesizedMetaTasks,
      skippedTaskIds: built.skippedTaskIds,
      sourceEntries: params.snapshot.entries,
      projections,
      businessEntries,
      goalStagePath: 'canonical/goal.json',
      committedGeneration: committedGeneration([...businessEntries, ...projections]),
    },
  };
}

function stageMigration(params: {
  paths: ZigrixPaths;
  source: ImportSource;
  snapshot: SourceSnapshot;
  epoch: string;
  importedAt: string;
  predecessorAuthorityGeneration: number;
  predecessorEpoch: string | null;
}): StagedMigration {
  let expected: ExpectedStagedMigration;
  try {
    expected = expectedStagedMigration(params);
  } catch (error) {
    if (error instanceof Error && /migration review|unsupported legacy task IDs/.test(error.message)) {
      const quarantinePath = quarantineDiagnostic(params.paths, 'migration_review_required', {
        sourceRoot: params.snapshot.sourceRoot,
        sourceGeneration: params.snapshot.sourceGeneration,
        sourceEntries: params.snapshot.entries,
        error: error.message,
      });
      throw new Error(`${error.message}; preserved review evidence at ${quarantinePath}`);
    }
    throw error;
  }
  const stageDir = path.join(params.paths.snapshotsDir, `migration-${params.epoch}`);
  assertNoSymlinkHierarchy(stageDir, false, 'migration stage hierarchy');
  createDirectoryAnchored(params.paths.snapshotsDir, path.basename(stageDir));
  const intent: StageIntent = {
    schemaVersion: 1,
    kind: 'orchestration_migration_intent',
    epoch: params.epoch,
    transitionAt: params.importedAt,
    predecessorAuthorityGeneration: params.predecessorAuthorityGeneration,
    predecessorEpoch: params.predecessorEpoch,
  };
  writeJsonDurable(stageIntentPath(stageDir), intent);

  for (const entry of params.snapshot.entries) {
    writeBufferAtomicDurable(stagedPath(stageDir, 'source', entry.sourcePath), params.snapshot.contents.get(entry.sourcePath) as Buffer);
  }
  for (const entry of expected.manifest.projections) {
    writeBufferAtomicDurable(
      absoluteWithin(stageDir, entry.stagePath, 'projection stage path'),
      expected.projectionContents.get(entry.stagePath) as Buffer,
    );
  }
  writeBufferAtomicDurable(
    absoluteWithin(stageDir, expected.manifest.goalStagePath, 'goal stage path'),
    expected.goalBuffer,
  );
  const manifestPath = path.join(stageDir, 'manifest.json');
  writeJsonDurable(manifestPath, expected.manifest);
  fsyncDirectory(path.join(stageDir, 'source'));
  fsyncDirectory(path.join(stageDir, 'projection'));
  fsyncDirectory(path.join(stageDir, 'canonical'));
  fsyncDirectory(stageDir);
  const manifestRaw = readBufferNoFollow(manifestPath, 'migration manifest');
  return { stageDir, manifestPath, manifestHash: sha256(manifestRaw), manifest: expected.manifest };
}

function expectExactKeys(record: Record<string, unknown>, keys: readonly string[], location: string): void {
  const expected = [...keys].sort();
  const observed = Object.keys(record).sort();
  if (JSON.stringify(expected) !== JSON.stringify(observed)) throw new Error(`invalid migration manifest keys at ${location}`);
}

function expectManifestString(value: unknown, location: string, sha = false): string {
  const result = toNonEmptyString(value);
  if (result === null || (sha && !SHA256_RE.test(result))) throw new Error(`invalid migration manifest string at ${location}`);
  return result;
}

function expectManifestStringArray(value: unknown, location: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) throw new Error(`invalid migration manifest array at ${location}`);
  const result = value as string[];
  if (new Set(result).size !== result.length || [...result].sort().some((item, index) => item !== result[index])) throw new Error(`migration manifest array must be unique and sorted at ${location}`);
  return result;
}

function parseSourceEntry(value: unknown, location: string): SourceEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid migration manifest source entry at ${location}`);
  const record = value as Record<string, unknown>;
  expectExactKeys(record, ['sourcePath', 'sourceHash', 'size'], location);
  const sourcePath = expectManifestString(record.sourcePath, `${location}.sourcePath`);
  absoluteWithin('/manifest-source-root', sourcePath, `${location}.sourcePath`);
  if (!Number.isSafeInteger(record.size) || (record.size as number) < 0) throw new Error(`invalid migration manifest size at ${location}`);
  return { sourcePath, sourceHash: expectManifestString(record.sourceHash, `${location}.sourceHash`, true), size: record.size as number };
}

function parseProjectionEntry(value: unknown, location: string): ProjectionEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid migration manifest projection at ${location}`);
  const record = value as Record<string, unknown>;
  expectExactKeys(record, ['stagePath', 'destinationPath', 'contentHash', 'size'], location);
  const stagePath = expectManifestString(record.stagePath, `${location}.stagePath`);
  const destinationPath = expectManifestString(record.destinationPath, `${location}.destinationPath`);
  absoluteWithin('/manifest-stage-root', stagePath, `${location}.stagePath`);
  absoluteWithin('/manifest-destination-root', destinationPath, `${location}.destinationPath`);
  if (!stagePath.startsWith('projection/')) throw new Error(`projection stage path is outside projection hierarchy at ${location}`);
  if (!Number.isSafeInteger(record.size) || (record.size as number) < 0) throw new Error(`invalid migration manifest size at ${location}`);
  return { stagePath, destinationPath, contentHash: expectManifestString(record.contentHash, `${location}.contentHash`, true), size: record.size as number };
}

function parseBusinessEntry(value: unknown, location: string): BusinessEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`invalid migration manifest business entry at ${location}`);
  const record = value as Record<string, unknown>;
  expectExactKeys(record, ['destinationPath', 'contentHash'], location);
  const destinationPath = expectManifestString(record.destinationPath, `${location}.destinationPath`);
  absoluteWithin('/manifest-destination-root', destinationPath, `${location}.destinationPath`);
  return { destinationPath, contentHash: expectManifestString(record.contentHash, `${location}.contentHash`, true) };
}

function readManifest(manifestPath: string): MigrationManifest {
  const raw = readBufferNoFollow(manifestPath, 'migration manifest');
  const parsed = parseJsonObject(raw, manifestPath, sha256(raw));
  expectExactKeys(parsed, [
    'schemaVersion', 'kind', 'epoch', 'sourceRoot', 'sourceGeneration', 'createdAt',
    'predecessorAuthorityGeneration', 'predecessorEpoch', 'goalId', 'taskIds',
    'synthesizedMetaTasks', 'skippedTaskIds', 'sourceEntries', 'projections', 'businessEntries', 'goalStagePath',
    'committedGeneration',
  ], manifestPath);
  if (parsed.schemaVersion !== MIGRATION_MANIFEST_VERSION || parsed.kind !== 'orchestration_migration_manifest') throw new Error(`invalid migration manifest: ${manifestPath}`);
  if (!Array.isArray(parsed.sourceEntries) || !Array.isArray(parsed.projections) || !Array.isArray(parsed.businessEntries)) throw new Error(`invalid migration manifest entries: ${manifestPath}`);
  const manifest: MigrationManifest = {
    schemaVersion: MIGRATION_MANIFEST_VERSION,
    kind: 'orchestration_migration_manifest',
    epoch: expectManifestString(parsed.epoch, 'manifest.epoch'),
    sourceRoot: expectManifestString(parsed.sourceRoot, 'manifest.sourceRoot'),
    sourceGeneration: expectManifestString(parsed.sourceGeneration, 'manifest.sourceGeneration', true),
    createdAt: expectManifestString(parsed.createdAt, 'manifest.createdAt'),
    predecessorAuthorityGeneration: parsed.predecessorAuthorityGeneration as number,
    predecessorEpoch: parsed.predecessorEpoch as string | null,
    goalId: expectManifestString(parsed.goalId, 'manifest.goalId'),
    taskIds: expectManifestStringArray(parsed.taskIds, 'manifest.taskIds'),
    synthesizedMetaTasks: expectManifestStringArray(parsed.synthesizedMetaTasks, 'manifest.synthesizedMetaTasks'),
    skippedTaskIds: expectManifestStringArray(parsed.skippedTaskIds, 'manifest.skippedTaskIds'),
    sourceEntries: parsed.sourceEntries.map((entry, index) => parseSourceEntry(entry, `manifest.sourceEntries[${index}]`)),
    projections: parsed.projections.map((entry, index) => parseProjectionEntry(entry, `manifest.projections[${index}]`)),
    businessEntries: parsed.businessEntries.map((entry, index) => parseBusinessEntry(entry, `manifest.businessEntries[${index}]`)),
    goalStagePath: expectManifestString(parsed.goalStagePath, 'manifest.goalStagePath'),
    committedGeneration: expectManifestString(parsed.committedGeneration, 'manifest.committedGeneration', true),
  };
  if (!Number.isFinite(Date.parse(manifest.createdAt))) throw new Error('migration manifest createdAt must be an ISO timestamp');
  if (!Number.isSafeInteger(manifest.predecessorAuthorityGeneration) || manifest.predecessorAuthorityGeneration < 0) {
    throw new Error('migration manifest predecessor authority generation must be a non-negative safe integer');
  }
  if (manifest.predecessorEpoch !== null && (typeof manifest.predecessorEpoch !== 'string' || manifest.predecessorEpoch.length === 0)) {
    throw new Error('migration manifest predecessor epoch must be null or a non-empty string');
  }
  if (!MIGRATION_EPOCH_RE.test(manifest.epoch)) throw new Error('migration manifest epoch must be a lowercase UUID');
  if (!path.isAbsolute(manifest.sourceRoot) || path.normalize(manifest.sourceRoot) !== manifest.sourceRoot) throw new Error('migration manifest sourceRoot must be a normalized absolute path');
  absoluteWithin('/manifest-stage-root', manifest.goalStagePath, 'manifest.goalStagePath');
  if (manifest.goalStagePath !== 'canonical/goal.json') throw new Error('migration manifest has an unsupported Goal stage path');
  for (const [items, location] of [[manifest.sourceEntries.map((entry) => entry.sourcePath), 'sourceEntries'], [manifest.projections.map((entry) => entry.stagePath), 'projection stage paths'], [manifest.projections.map((entry) => entry.destinationPath), 'projection destinations'], [manifest.businessEntries.map((entry) => entry.destinationPath), 'business destinations']] as const) {
    if (new Set(items).size !== items.length) throw new Error(`migration manifest contains duplicate ${location}`);
  }
  const allDestinations = [...manifest.projections, ...manifest.businessEntries].map((entry) => entry.destinationPath);
  if (new Set(allDestinations).size !== allDestinations.length) {
    throw new Error('migration manifest destination set is not unique');
  }
  if (manifest.sourceEntries.some((entry, index) => index > 0 && (manifest.sourceEntries[index - 1] as SourceEntry).sourcePath.localeCompare(entry.sourcePath) >= 0)) throw new Error('migration manifest source entries must be uniquely sorted');
  if (manifest.projections.some((entry, index) => index > 0 && (manifest.projections[index - 1] as ProjectionEntry).destinationPath.localeCompare(entry.destinationPath) >= 0)) throw new Error('migration manifest projections must be uniquely sorted');
  if (manifest.skippedTaskIds.length > 0) throw new Error('migration manifest contains unsupported skipped task IDs');
  if (sourceGeneration(manifest.sourceEntries) !== manifest.sourceGeneration) throw new Error('migration manifest source generation mismatch');
  if (committedGeneration([...manifest.businessEntries, ...manifest.projections]) !== manifest.committedGeneration) throw new Error('migration manifest committed generation mismatch');
  return manifest;
}

function quarantineDiagnostic(paths: ZigrixPaths, kind: string, details: Record<string, unknown>): string {
  durableEnsureDirectory(paths.quarantineDir);
  const value = { schemaVersion: 1, kind, ...details };
  const contents = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  const digest = sha256(JSON.stringify({ kind, details }));
  const basePath = path.join(paths.quarantineDir, `${kind}-${digest}.json`);
  try {
    const existing = readBufferNoFollow(basePath, 'migration quarantine evidence');
    if (existing.equals(contents)) return basePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      writeBufferAtomicDurable(basePath, contents);
      return basePath;
    }
    const collisionPath = path.join(paths.quarantineDir, `${kind}-${digest}-${randomUUID()}.json`);
    writeBufferAtomicDurable(collisionPath, contents);
    return collisionPath;
  }
  const collisionPath = path.join(paths.quarantineDir, `${kind}-${digest}-${randomUUID()}.json`);
  writeBufferAtomicDurable(collisionPath, contents);
  return collisionPath;
}

function exactSourceEntries(left: readonly SourceEntry[], right: readonly SourceEntry[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function validateStagedMigration(paths: ZigrixPaths, staged: StagedMigration, snapshot?: SourceSnapshot): GoalRecord {
  const manifestRaw = readBufferNoFollow(staged.manifestPath, 'migration manifest');
  if (sha256(manifestRaw) !== staged.manifestHash) throw new Error('migration manifest hash mismatch');
  const manifest = readManifest(staged.manifestPath);
  if (JSON.stringify(manifest) !== JSON.stringify(staged.manifest)) throw new Error('migration manifest changed after validation');
  const expectedStageDir = path.join(paths.snapshotsDir, `migration-${manifest.epoch}`);
  if (path.resolve(staged.stageDir) !== path.resolve(expectedStageDir) || path.resolve(staged.manifestPath) !== path.resolve(path.join(expectedStageDir, 'manifest.json'))) {
    throw new Error('migration stage directory and manifest path are not bound to the manifest epoch');
  }
  const intent = readStageIntent(staged.stageDir);
  if (
    intent.epoch !== manifest.epoch
    || intent.transitionAt !== manifest.createdAt
    || intent.predecessorAuthorityGeneration !== manifest.predecessorAuthorityGeneration
    || intent.predecessorEpoch !== manifest.predecessorEpoch
  ) {
    throw new Error('migration staged intent does not match manifest transition identity and predecessor');
  }
  let rebuilt: ExpectedStagedMigration | undefined;
  if (snapshot && (manifest.sourceRoot !== snapshot.sourceRoot || manifest.sourceGeneration !== snapshot.sourceGeneration || !exactSourceEntries(manifest.sourceEntries, snapshot.entries))) {
    throw new Error('migration manifest source entries do not match the immutable source snapshot');
  }
  if (snapshot) {
    rebuilt = expectedStagedMigration({
      paths,
      source: importSourceFromRoot(snapshot.sourceRoot),
      snapshot,
      epoch: manifest.epoch,
      importedAt: intent.transitionAt,
      predecessorAuthorityGeneration: manifest.predecessorAuthorityGeneration,
      predecessorEpoch: manifest.predecessorEpoch,
    });
    if (JSON.stringify(manifest) !== JSON.stringify(rebuilt.manifest)) {
      throw new Error('migration manifest does not match the deterministic migration rebuilt from the immutable snapshot');
    }
  }
  const expectedStageFiles = new Set([
    ...manifest.sourceEntries.map((entry) => `source/${entry.sourcePath}`),
    ...manifest.projections.map((entry) => entry.stagePath),
    manifest.goalStagePath,
    'manifest.json',
    'intent.json',
  ]);
  const observedStageFiles = collectFiles(staged.stageDir).map((filePath) =>
    relativeWithin(staged.stageDir, filePath, 'staged migration entry')
  );
  const extraStageFiles = observedStageFiles.filter((entry) => !expectedStageFiles.has(entry));
  const missingStageFiles = [...expectedStageFiles].filter((entry) => !observedStageFiles.includes(entry));
  if (extraStageFiles.length > 0 || missingStageFiles.length > 0) {
    throw new Error(`migration staged entry set mismatch; extra=${extraStageFiles.join(',')} missing=${missingStageFiles.join(',')}`);
  }
  for (const entry of manifest.sourceEntries) {
    const contents = readBufferNoFollow(absoluteWithin(staged.stageDir, `source/${entry.sourcePath}`, 'staged source entry'), 'staged source entry');
    if (contents.byteLength !== entry.size || sha256(contents) !== entry.sourceHash) throw new Error(`staged source entry hash mismatch: ${entry.sourcePath}`);
    if (snapshot && !contents.equals(snapshot.contents.get(entry.sourcePath) as Buffer)) throw new Error(`staged source bytes differ from immutable snapshot: ${entry.sourcePath}`);
  }
  for (const entry of manifest.projections) {
    const contents = readBufferNoFollow(absoluteWithin(staged.stageDir, entry.stagePath, 'staged projection'), 'staged projection');
    if (contents.byteLength !== entry.size || sha256(contents) !== entry.contentHash) throw new Error(`staged projection hash mismatch: ${entry.stagePath}`);
    absoluteWithin(paths.baseDir, entry.destinationPath, 'projection destination');
    const expectedContents = rebuilt?.projectionContents.get(entry.stagePath);
    if (expectedContents && !contents.equals(expectedContents)) {
      throw new Error(`staged projection bytes differ from deterministic migration: ${entry.stagePath}`);
    }
  }
  const goalContents = readBufferNoFollow(absoluteWithin(staged.stageDir, manifest.goalStagePath, 'staged goal'), 'staged Goal');
  if (rebuilt && !goalContents.equals(rebuilt.goalBuffer)) {
    throw new Error('staged Goal bytes differ from deterministic migration');
  }
  const goal = validateGoalRecord(parseJsonObject(goalContents, manifest.goalStagePath, sha256(goalContents)), manifest.goalStagePath);
  if (goal.goalId !== manifest.goalId) throw new Error('staged Goal identity does not match manifest');
  const expectedGoalDestination = relativeWithin(paths.baseDir, resolveGoalPath(paths, goal.goalId), 'goal destination');
  if (manifest.businessEntries.length !== 1 || manifest.businessEntries[0]?.destinationPath !== expectedGoalDestination || manifest.businessEntries[0]?.contentHash !== sha256(goalContents)) {
    throw new Error('staged Goal is not uniquely bound to its destination and business hash');
  }
  return goal;
}

function expectedDestinationEntries(manifest: MigrationManifest): Map<string, string> {
  return new Map([...manifest.projections, ...manifest.businessEntries].map((entry) => [entry.destinationPath, entry.contentHash]));
}

function collectManagedDestinationFiles(paths: ZigrixPaths): string[] {
  const files = [
    ...collectFiles(paths.tasksDir),
    ...collectFiles(paths.evidenceDir),
    ...collectFiles(paths.promptsDir),
    ...collectFiles(paths.goalsDir),
    ...collectFiles(paths.dispatchAttemptsDir),
  ];
  for (const filePath of [paths.eventsFile, paths.indexFile]) {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`managed migration destination must be a regular file: ${filePath}`);
      files.push(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return files;
}

function validateDestinationSet(paths: ZigrixPaths, manifest: MigrationManifest, allowMissing: boolean): void {
  const expected = expectedDestinationEntries(manifest);
  const observed = new Set<string>();
  for (const filePath of collectManagedDestinationFiles(paths)) {
    const relative = relativeWithin(paths.baseDir, filePath, 'managed migration destination');
    const expectedHash = expected.get(relative);
    if (!expectedHash) throw new Error(`unexpected migration destination entry: ${relative}`);
    const observedHash = sha256(readBufferNoFollow(filePath, 'managed migration destination'));
    if (observedHash !== expectedHash) throw new Error(`migration destination hash mismatch: ${relative}; expected ${expectedHash}, observed ${observedHash}`);
    observed.add(relative);
  }
  if (!allowMissing) {
    const missing = [...expected.keys()].filter((entry) => !observed.has(entry));
    if (missing.length > 0) throw new Error(`missing migration destination entries: ${missing.join(', ')}`);
  }
}

function findOrphanStage(
  paths: ZigrixPaths,
  snapshot: SourceSnapshot,
  excludedEpochs: ReadonlySet<string>,
  predecessorAuthorityGeneration: number,
  predecessorEpoch: string | null,
): StagedMigration | null {
  const directories = fs.readdirSync(paths.snapshotsDir, { withFileTypes: true })
    .filter((entry) => entry.name.startsWith('migration-'))
    .map((entry) => {
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`invalid migration stage hierarchy entry: ${entry.name}`);
      return path.join(paths.snapshotsDir, entry.name);
    });
  let matched: StagedMigration | null = null;
  for (const stageDir of directories.sort()) {
    if (excludedEpochs.has(path.basename(stageDir).replace(/^migration-/, ''))) continue;
    const manifestPath = path.join(stageDir, 'manifest.json');
    try {
      fs.lstatSync(manifestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const quarantinePath = quarantineDiagnostic(paths, 'migration_orphan_incomplete', { stageDir });
        throw new Error(`incomplete migration orphan preserved and quarantined at ${quarantinePath}`);
      }
      throw error;
    }
    try {
      const manifestRaw = readBufferNoFollow(manifestPath, 'orphan migration manifest');
      const manifest = readManifest(manifestPath);
      const staged = { stageDir, manifestPath, manifestHash: sha256(manifestRaw), manifest };
      if (manifest.sourceRoot !== snapshot.sourceRoot || manifest.sourceGeneration !== snapshot.sourceGeneration || !exactSourceEntries(manifest.sourceEntries, snapshot.entries)) {
        throw new Error(`source mismatch: expected ${snapshot.sourceRoot} ${snapshot.sourceGeneration}, observed ${manifest.sourceRoot} ${manifest.sourceGeneration}`);
      }
      validateStagedMigration(paths, staged, snapshot);
      assertStagePredecessor(staged, predecessorAuthorityGeneration, predecessorEpoch);
      if (matched !== null) {
        const quarantinePath = quarantineDiagnostic(paths, 'migration_orphan_ambiguous', {
          firstManifestPath: matched.manifestPath,
          secondManifestPath: manifestPath,
        });
        throw new Error(`multiple recoverable migration orphans quarantined at ${quarantinePath}`);
      }
      matched = staged;
    } catch (error) {
      const quarantinePath = quarantineDiagnostic(paths, 'migration_orphan_mismatch', { manifestPath, error: error instanceof Error ? error.message : String(error) });
      throw new Error(`migration orphan hash mismatch quarantined at ${quarantinePath}: integrity validation failed`);
    }
  }
  return matched;
}

function ensureDestinationEmpty(paths: ZigrixPaths): void {
  const occupied = collectManagedDestinationFiles(paths).filter((filePath) => {
    if (filePath !== paths.eventsFile && filePath !== paths.indexFile) return true;
    return fs.statSync(filePath).size > 0;
  });
  if (occupied.length > 0) throw new Error('refusing to import into non-empty runtime state; use a clean zigrix baseDir');
}

function reconcileRolledBackDestinations(
  paths: ZigrixPaths,
  historical: MigrationManifest,
  next: MigrationManifest,
): void {
  const historicalDestinations = expectedDestinationEntries(historical);
  const nextDestinations = expectedDestinationEntries(next);
  const observed = new Set<string>();
  for (const filePath of collectManagedDestinationFiles(paths)) {
    const relative = relativeWithin(paths.baseDir, filePath, 'historical migration destination');
    const observedHash = sha256(readBufferNoFollow(filePath, 'historical migration destination'));
    const historicalHash = historicalDestinations.get(relative);
    const nextHash = nextDestinations.get(relative);
    if (observedHash !== historicalHash && observedHash !== nextHash) {
      throw new Error(`rolled-back migration destination is neither historical nor staged: ${relative}`);
    }
    observed.add(relative);
  }
  const missingRetained = [...historicalDestinations.keys()]
    .filter((destination) => nextDestinations.has(destination) && !observed.has(destination));
  if (missingRetained.length > 0) {
    throw new Error(`rolled-back migration retained destinations are missing: ${missingRetained.join(', ')}`);
  }
  for (const destinationPath of historicalDestinations.keys()) {
    if (nextDestinations.has(destinationPath) || !observed.has(destinationPath)) continue;
    const destination = absoluteWithin(paths.baseDir, destinationPath, 'historical migration destination');
    assertNoSymlinkHierarchy(destination, true, 'historical migration destination');
    unlinkAnchoredDurable(destination);
  }
}
function commitStage(paths: ZigrixPaths, staged: StagedMigration, snapshot: SourceSnapshot, replaceExisting = false): GoalRecord {
  const goal = validateStagedMigration(paths, staged, snapshot);
  if (!replaceExisting) validateDestinationSet(paths, staged.manifest, true);
  for (const entry of staged.manifest.projections) {
    const source = absoluteWithin(staged.stageDir, entry.stagePath, 'staged projection');
    const destination = absoluteWithin(paths.baseDir, entry.destinationPath, 'projection destination');
    if (replaceExisting) {
      writeBufferAtomicDurable(destination, readBufferNoFollow(source, 'staged projection'));
      continue;
    }
    try {
      fs.lstatSync(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') writeBufferAtomicDurable(destination, readBufferNoFollow(source, 'staged projection'));
      else throw error;
    }
  }
  const destination = resolveGoalPath(paths, goal.goalId);
  if (replaceExisting) {
    writeBufferAtomicDurable(
      destination,
      readBufferNoFollow(absoluteWithin(staged.stageDir, staged.manifest.goalStagePath, 'staged Goal'), 'staged Goal'),
    );
    readGoalRecord(paths, goal.goalId);
  } else {
    try {
      fs.lstatSync(destination);
      readGoalRecord(paths, goal.goalId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        writeBufferAtomicDurable(
          destination,
          readBufferNoFollow(absoluteWithin(staged.stageDir, staged.manifest.goalStagePath, 'staged Goal'), 'staged Goal'),
        );
        readGoalRecord(paths, goal.goalId);
      } else {
        throw error;
      }
    }
  }
  validateDestinationSet(paths, staged.manifest, false);
  return goal;
}

function countSource(taskIds: string[], snapshot: SourceSnapshot): Record<string, number> {
  const evidence = snapshot.entries.filter((entry) => entry.sourcePath.startsWith('evidence/') && taskIds.includes(entry.sourcePath.split('/')[1] ?? ''));
  const projectedEvidence = evidence.filter((entry) => path.posix.basename(entry.sourcePath) !== '_merged.json');
  return {
    tasks: taskIds.length,
    evidenceDirs: new Set(projectedEvidence.map((entry) => entry.sourcePath.split('/')[1])).size,
    evidenceFiles: projectedEvidence.length,
    mergedFiles: evidence.length - projectedEvidence.length,
    prompts: snapshot.entries.filter((entry) => entry.sourcePath.startsWith('prompts/')).length,
    events: parseEvents(snapshot).length,
  };
}

function countImported(paths: ZigrixPaths, manifest: MigrationManifest): Record<string, number> {
  const destinationPaths = manifest.projections.map((entry) => entry.destinationPath);
  return {
    tasks: manifest.taskIds.filter((taskId) => destinationPaths.includes(relativeWithin(paths.baseDir, path.join(paths.tasksDir, `${taskId}.meta.json`), 'task projection'))).length,
    evidenceDirs: new Set(destinationPaths.filter((entry) => entry.startsWith(`${relativeWithin(paths.baseDir, paths.evidenceDir, 'evidence directory')}/`)).map((entry) => entry.split('/')[1])).size,
    evidenceFiles: destinationPaths.filter((entry) => entry.startsWith(`${relativeWithin(paths.baseDir, paths.evidenceDir, 'evidence directory')}/`)).length,
    mergedFiles: 0,
    prompts: destinationPaths.filter((entry) => entry.startsWith(`${relativeWithin(paths.baseDir, paths.promptsDir, 'prompts directory')}/`)).length,
    events: parseEvents({ sourceRoot: '', sourceGeneration: '', entries: [], contents: new Map([['tasks.jsonl', readBufferNoFollow(paths.eventsFile, 'imported events')]]) }).length,
  };
}

function snapshotFromStage(staged: StagedMigration): SourceSnapshot {
  const contents = new Map<string, Buffer>();
  for (const entry of staged.manifest.sourceEntries) {
    const content = readBufferNoFollow(
      absoluteWithin(staged.stageDir, `source/${entry.sourcePath}`, 'rollback staged source'),
      'rollback staged source',
    );
    if (content.byteLength !== entry.size || sha256(content) !== entry.sourceHash) {
      throw new Error(`rollback staged source hash mismatch: ${entry.sourcePath}`);
    }
    contents.set(entry.sourcePath, content);
  }
  return {
    sourceRoot: staged.manifest.sourceRoot,
    sourceGeneration: staged.manifest.sourceGeneration,
    entries: staged.manifest.sourceEntries,
    contents,
  };
}
function migrationReportPath(paths: ZigrixPaths, epoch: string): string {
  return path.join(paths.runsDir, `migration-import-orchestration-${epoch}.json`);
}

function importedIndex(paths: ZigrixPaths): Record<string, unknown> | null {
  try {
    const contents = readBufferNoFollow(paths.indexFile, 'imported index');
    return parseJsonObject(contents, paths.indexFile, sha256(contents));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function historicallyOwnedEpochs(paths: ZigrixPaths, maximumAuthorityGeneration: number): Set<string> {
  const epochs = new Set<string>();
  for (const filePath of collectFiles(paths.runsDir)) {
    if (!/^migration-import-orchestration-[0-9a-f-]+\.json$/.test(path.basename(filePath))) continue;
    const raw = readBufferNoFollow(filePath, 'historical migration report');
    const report = parseJsonObject(raw, filePath, sha256(raw));
    if (report.action !== 'migrate.import-orchestration' || typeof report.epoch !== 'string') {
      throw new Error(`invalid historical migration report identity: ${filePath}`);
    }
    const cutover = report.cutover;
    if (!cutover || typeof cutover !== 'object' || Array.isArray(cutover)) {
      throw new Error(`invalid historical migration report cutover: ${filePath}`);
    }
    const generation = (cutover as Record<string, unknown>).authorityGeneration;
    if (!Number.isSafeInteger(generation) || (generation as number) < 1) {
      throw new Error(`invalid historical migration report generation: ${filePath}`);
    }
    if ((generation as number) <= maximumAuthorityGeneration) epochs.add(report.epoch);
  }
  return epochs;
}
function canonicalRepeatPredecessorEpoch(paths: ZigrixPaths, authorityGeneration: number): string | null {
  let latest: { generation: number; epoch: string } | null = null;
  for (const filePath of collectFiles(paths.runsDir)) {
    if (!/^migration-import-orchestration-[0-9a-f-]+\.json$/.test(path.basename(filePath))) continue;
    const raw = readBufferNoFollow(filePath, 'historical migration report');
    const report = parseJsonObject(raw, filePath, sha256(raw));
    const cutover = report.cutover;
    if (
      report.action !== 'migrate.import-orchestration'
      || typeof report.epoch !== 'string'
      || !cutover
      || typeof cutover !== 'object'
      || Array.isArray(cutover)
    ) continue;
    const generation = (cutover as Record<string, unknown>).authorityGeneration;
    if (
      Number.isSafeInteger(generation)
      && (generation as number) < authorityGeneration
      && (latest === null || (generation as number) > latest.generation)
    ) {
      latest = { generation: generation as number, epoch: report.epoch };
    }
  }
  return latest?.epoch ?? null;
}
function buildReport(params: {
  paths: ZigrixPaths;
  source: ImportSource;
  snapshot: SourceSnapshot;
  staged: StagedMigration;
  marker: AuthorityMarker;
  idempotent: boolean;
}): ImportReport {
  const sourceCounts = countSource(params.staged.manifest.taskIds, params.snapshot);
  const importedCounts = countImported(params.paths, params.staged.manifest);
  const sourceIndex = snapshotJson(params.snapshot, 'index.json');
  const destinationIndex = importedIndex(params.paths);
  const sameIndexField = (field: 'statusBuckets' | 'activeTasks'): boolean =>
    JSON.stringify(sourceIndex?.[field] ?? null) === JSON.stringify(destinationIndex?.[field] ?? null);
  const parity = {
    tasks: sourceCounts.tasks === importedCounts.tasks,
    evidenceDirs: sourceCounts.evidenceDirs === importedCounts.evidenceDirs,
    evidenceFiles: sourceCounts.evidenceFiles === importedCounts.evidenceFiles,
    mergedFiles: importedCounts.mergedFiles === 0,
    prompts: sourceCounts.prompts === importedCounts.prompts,
    events: sourceCounts.events === importedCounts.events,
    statusBuckets: sameIndexField('statusBuckets'),
    activeTasks: sameIndexField('activeTasks'),
  };
  const ok = Object.values(parity).every(Boolean);
  const reportPath = migrationReportPath(params.paths, params.marker.epoch as string);
  return {
    ok,
    action: 'migrate.import-orchestration',
    fromDir: params.source.baseDir,
    destinationBaseDir: params.paths.baseDir,
    importedTaskIds: params.staged.manifest.taskIds,
    synthesizedMetaTasks: params.staged.manifest.synthesizedMetaTasks,
    skippedTaskIds: [],
    counts: { source: sourceCounts, imported: importedCounts },
    parity,
    stateCheck: {
      ok,
      mode: 'migration_integrity',
      checks: Object.entries(parity).map(([name, passed]) => ({ name, ok: passed })),
    },
    warnings: [],
    reportPath,
    epoch: params.marker.epoch as string,
    sourceGeneration: params.marker.sourceGeneration as string,
    cutover: {
      authority: 'goal-v1',
      authorityGeneration: params.marker.authorityGeneration,
      committedGeneration: params.marker.committedGeneration as string,
      markerPath: params.paths.authorityMarkerFile,
      markerLast: true,
      committedAt: params.marker.cutoverAt as string,
      idempotent: params.idempotent,
    },
    quarantine: { status: 'none', paths: [] },
    rollback: {
      eligible: params.marker.businessMutationGeneration === 0,
      businessMutationGeneration: params.marker.businessMutationGeneration,
      boundary: params.marker.businessMutationGeneration === 0 ? 'pre_business_mutation' : 'rollback_boundary_passed',
    },
  };
}

function persistAndVerifyReport(report: ImportReport, allowCreate: boolean): ImportReport {
  const durableReport = report.cutover.idempotent
    ? { ...report, cutover: { ...report.cutover, idempotent: false } }
    : report;
  const contents = Buffer.from(`${JSON.stringify(durableReport, null, 2)}\n`, 'utf8');
  try {
    const existing = readBufferNoFollow(durableReport.reportPath, 'migration report');
    if (!existing.equals(contents)) throw new Error(`durable migration report content mismatch: ${durableReport.reportPath}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!allowCreate) throw new Error(`canonical migration report is missing: ${durableReport.reportPath}`);
    writeBufferAtomicDurable(durableReport.reportPath, contents);
  }
  const persisted = readBufferNoFollow(durableReport.reportPath, 'migration report');
  const expectedHash = sha256(contents);
  if (sha256(persisted) !== expectedHash || !persisted.equals(contents)) {
    throw new Error(`durable migration report hash mismatch: ${durableReport.reportPath}`);
  }
  const parsed = parseJsonObject(persisted, durableReport.reportPath, expectedHash);
  if (JSON.stringify(parsed) !== JSON.stringify(durableReport)) {
    throw new Error(`durable migration report validation failed: ${durableReport.reportPath}`);
  }
  return report;
}

function stagedFromMarker(paths: ZigrixPaths, marker: AuthorityMarker): StagedMigration {
  const manifestPath = absoluteWithin(paths.baseDir, marker.manifestPath as string, 'authority manifest path');
  const raw = readBufferNoFollow(manifestPath, 'canonical authority manifest');
  if (sha256(raw) !== marker.manifestHash) throw new Error('canonical authority manifest hash mismatch');
  const manifest = readManifest(manifestPath);
  if (manifest.epoch !== marker.epoch || manifest.sourceGeneration !== marker.sourceGeneration || manifest.committedGeneration !== marker.committedGeneration) {
    throw new Error('canonical authority marker and manifest disagree');
  }
  return { stageDir: path.dirname(manifestPath), manifestPath, manifestHash: marker.manifestHash as string, manifest };
}
function recoverInterruptedCanonicalCutover(params: {
  paths: ZigrixPaths;
  source: ImportSource;
  snapshot: SourceSnapshot;
  marker: AuthorityMarker;
  predecessor: AuthorityMarker | null;
  epochLease: AuthorityEpochLease;
}): ImportReport {
  if (params.marker.authority !== 'goal-v1' || params.marker.businessMutationGeneration !== 0) {
    throw new Error('interrupted authority state is not an eligible migration cutover');
  }
  ensureBaseState(params.paths);
  durabilizeExistingHierarchy(params.paths);
  validateHierarchyBeforeMutation(params.paths, params.source.baseDir);
  const staged = stagedFromMarker(params.paths, params.marker);
  const expectedManifestPath = relativeWithin(params.paths.baseDir, staged.manifestPath, 'manifest path');
  if (
    params.marker.epoch !== staged.manifest.epoch
    || params.marker.sourceGeneration !== staged.manifest.sourceGeneration
    || params.marker.committedGeneration !== staged.manifest.committedGeneration
    || params.marker.manifestPath !== expectedManifestPath
    || params.marker.manifestHash !== staged.manifestHash
    || staged.manifest.sourceRoot !== params.source.baseDir
  ) {
    throw new Error('interrupted canonical cutover witness does not match the durable migration stage');
  }
  assertSourceUnchanged(params.snapshot);
  validateStagedMigration(params.paths, staged, params.snapshot);
  assertStagePredecessor(
    staged,
    params.predecessor?.authorityGeneration ?? 0,
    params.predecessor?.epoch ?? null,
  );
  validateDestinationSet(params.paths, staged.manifest, false);
  let report: ImportReport | undefined;
  const marker = withAuthorityEpochLockReentry(params.paths, params.epochLease, () => commitCanonicalAuthorityCutover(params.paths, {
    expectedAuthorityGeneration: params.predecessor?.authorityGeneration ?? 0,
    expectedEpoch: params.predecessor?.epoch ?? null,
    expectedBusinessMutationGeneration: 0,
    epoch: params.marker.epoch,
    sourceGeneration: params.marker.sourceGeneration,
    committedGeneration: params.marker.committedGeneration,
    manifestPath: params.marker.manifestPath,
    manifestHash: params.marker.manifestHash,
    cutoverAt: params.marker.cutoverAt,
    prepareCanonicalState: () => {
      assertSourceUnchanged(params.snapshot);
      validateStagedMigration(params.paths, staged, params.snapshot);
      assertStagePredecessor(
        staged,
        params.predecessor?.authorityGeneration ?? 0,
        params.predecessor?.epoch ?? null,
      );
      validateDestinationSet(params.paths, staged.manifest, false);
      report = buildReport({
        paths: params.paths,
        source: params.source,
        snapshot: params.snapshot,
        staged,
        marker: params.marker,
        idempotent: false,
      });
      if (!report.ok) throw new Error('migration parity validation failed before interrupted authority recovery');
      persistAndVerifyReport(report, false);
      assertSourceUnchanged(params.snapshot);
    },
  }));
  if (!report) throw new Error('interrupted migration report was not prepared before authority recovery');
  if (marker.authorityGeneration !== report.cutover.authorityGeneration) {
    throw new Error('recovered authority marker generation does not match the durable migration report');
  }
  return report;
}

function importOrchestrationStateLocked(
  paths: ZigrixPaths,
  params: { fromDir: string; hooks?: ImportOrchestrationHooks },
  epochLease: AuthorityEpochLease,
): ImportReport {
  const source = validateHierarchyBeforeMutation(paths, params.fromDir);
  const snapshot = snapshotSource(source.baseDir);
  const authority = readAuthorityMarker(paths);
  if (authority.state === 'corrupt_canonical') {
    if (authority.interruptedMarker?.authority === 'goal-v1'
      && authority.interruptedMarker.businessMutationGeneration === 0) {
      return recoverInterruptedCanonicalCutover({
        paths,
        source,
        snapshot,
        marker: authority.interruptedMarker,
        predecessor: authority.interruptedPreviousMarker ?? null,
        epochLease,
      });
    }
    throw new Error(`corrupt canonical authority quarantined at ${authority.quarantinePath}; legacy fallback is disabled`);
  }
  if (authority.state === 'canonical') {
    try {
      return withAuthorityEpochLockReentry(paths, epochLease, () => withCanonicalAuthorityFence(paths, authority.marker.authorityGeneration, (fencedMarker) => {
        if (fencedMarker.sourceGeneration !== snapshot.sourceGeneration) throw new Error(`canonical authority already committed a different source generation: ${fencedMarker.sourceGeneration}`);
        const staged = stagedFromMarker(paths, fencedMarker);
        if (staged.manifest.sourceRoot !== source.baseDir) throw new Error(`canonical authority belongs to a different source root: ${staged.manifest.sourceRoot}`);
        validateStagedMigration(paths, staged, snapshot);
        assertStagePredecessor(
          staged,
          fencedMarker.authorityGeneration - 1,
          canonicalRepeatPredecessorEpoch(paths, fencedMarker.authorityGeneration),
        );
        validateDestinationSet(paths, staged.manifest, false);
        const report = buildReport({ paths, source, snapshot, staged, marker: fencedMarker, idempotent: true });
        if (!report.ok) throw new Error('canonical migration parity validation failed');
        persistAndVerifyReport(report, false);
        params.hooks?.beforeCanonicalRepeatReturn?.({
          epoch: fencedMarker.epoch,
          sourceGeneration: fencedMarker.sourceGeneration,
          authorityGeneration: fencedMarker.authorityGeneration,
        });
        assertSourceUnchanged(snapshot);
        return report;
      }));
    } catch (error) {
      const quarantinePath = quarantineDiagnostic(paths, 'corrupt_canonical', { markerPath: paths.authorityMarkerFile, epoch: authority.marker.epoch, error: error instanceof Error ? error.message : String(error) });
      throw new Error(`corrupt canonical state quarantined at ${quarantinePath}; legacy fallback is disabled`);
    }
  }
  ensureBaseState(paths);
  durabilizeExistingHierarchy(paths);
  validateHierarchyBeforeMutation(paths, params.fromDir);

  const historicalStage = authority.state === 'legacy' && authority.marker?.authority === 'legacy'
    ? stagedFromMarker(paths, authority.marker)
    : null;
  if (historicalStage) validateStagedMigration(paths, historicalStage);
  const ownedEpochs = historicallyOwnedEpochs(paths, authority.marker?.authorityGeneration ?? 0);
  const predecessorAuthorityGeneration = authority.marker?.authorityGeneration ?? 0;
  const predecessorEpoch = authority.marker?.epoch ?? null;
  let staged = findOrphanStage(
    paths,
    snapshot,
    ownedEpochs,
    predecessorAuthorityGeneration,
    predecessorEpoch,
  );
  if (staged === null && historicalStage === null && (collectFiles(paths.goalsDir).length > 0 || collectFiles(paths.dispatchAttemptsDir).length > 0)) {
    const quarantinePath = quarantineDiagnostic(paths, 'canonical_orphan_unowned', {
      goals: collectFiles(paths.goalsDir).map((filePath) => relativeWithin(paths.baseDir, filePath, 'orphan Goal')),
      dispatchAttempts: collectFiles(paths.dispatchAttemptsDir).map((filePath) => relativeWithin(paths.baseDir, filePath, 'orphan DispatchAttempt')),
    });
    throw new Error(`unowned canonical orphan quarantined at ${quarantinePath}; legacy fallback is disabled`);
  }
  if (staged === null) {
    if (historicalStage === null) ensureDestinationEmpty(paths);
    const epoch = randomUUID();
    staged = stageMigration({
      paths,
      source,
      snapshot,
      epoch,
      importedAt: nowIso(),
      predecessorAuthorityGeneration,
      predecessorEpoch,
    });
  }
  params.hooks?.afterStageDurable?.({ epoch: staged.manifest.epoch, manifestPath: staged.manifestPath, sourceGeneration: staged.manifest.sourceGeneration });
  assertStagePredecessor(staged, predecessorAuthorityGeneration, predecessorEpoch);

  const committedStage = staged;
  const cutoverAt = committedStage.manifest.createdAt;
  const expectedAuthorityGeneration = (authority.marker?.authorityGeneration ?? 0) + 1;
  const plannedMarker = createCanonicalAuthorityMarker({
    authorityGeneration: expectedAuthorityGeneration,
    epoch: committedStage.manifest.epoch,
    sourceGeneration: committedStage.manifest.sourceGeneration,
    committedGeneration: committedStage.manifest.committedGeneration,
    manifestPath: relativeWithin(paths.baseDir, committedStage.manifestPath, 'manifest path'),
    manifestHash: committedStage.manifestHash,
    cutoverAt,
  });
  let report: ImportReport | undefined;
  const marker = withAuthorityEpochLockReentry(paths, epochLease, () => commitCanonicalAuthorityCutover(paths, {
    expectedAuthorityGeneration: authority.marker?.authorityGeneration ?? 0,
    expectedEpoch: authority.marker?.epoch ?? null,
    expectedBusinessMutationGeneration: 0,
    epoch: committedStage.manifest.epoch,
    sourceGeneration: committedStage.manifest.sourceGeneration,
    committedGeneration: committedStage.manifest.committedGeneration,
    manifestPath: plannedMarker.manifestPath,
    manifestHash: committedStage.manifestHash,
    cutoverAt,
    prepareCanonicalState: () => {
      assertSourceUnchanged(snapshot);
      validateStagedMigration(paths, committedStage, snapshot);
      assertStagePredecessor(committedStage, predecessorAuthorityGeneration, predecessorEpoch);
      if (historicalStage) reconcileRolledBackDestinations(paths, historicalStage.manifest, committedStage.manifest);
      else validateDestinationSet(paths, committedStage.manifest, true);
      const goal = commitStage(paths, committedStage, snapshot, historicalStage !== null);
      validateDestinationSet(paths, committedStage.manifest, false);
      report = buildReport({ paths, source, snapshot, staged: committedStage, marker: plannedMarker, idempotent: false });
      if (!report.ok) throw new Error('migration parity validation failed before authority commit');
      persistAndVerifyReport(report, true);
      params.hooks?.beforeAuthorityWrite?.({
        epoch: committedStage.manifest.epoch,
        markerPath: paths.authorityMarkerFile,
        goalPath: resolveGoalPath(paths, goal.goalId),
        reportPath: report.reportPath,
      });
      assertSourceUnchanged(snapshot);
      validateStagedMigration(paths, committedStage, snapshot);
      assertStagePredecessor(committedStage, predecessorAuthorityGeneration, predecessorEpoch);
      validateDestinationSet(paths, committedStage.manifest, false);
      persistAndVerifyReport(report, true);
    },
  }));
  if (!report) throw new Error('migration report was not durably prepared before authority commit');
  if (marker.authorityGeneration !== expectedAuthorityGeneration) throw new Error('committed authority generation differs from prepared migration report');
  params.hooks?.afterAuthorityCommit?.({ epoch: marker.epoch, markerPath: paths.authorityMarkerFile, reportPath: report.reportPath });
  return report;
}

export function importOrchestrationState(
  paths: ZigrixPaths,
  params: { fromDir: string; hooks?: ImportOrchestrationHooks },
): ImportReport {
  validateHierarchyBeforeMutation(paths, params.fromDir);
  return withAuthorityEpochLock(paths, (lease) => importOrchestrationStateLocked(paths, params, lease));
}
export type RollbackReport = {
  ok: true;
  action: 'migrate.rollback-orchestration';
  epoch: string;
  authorityGeneration: number;
  rollback: { eligible: false; boundary: 'rolled_back_before_business_mutation'; preservedCanonicalDiagnostics: true };
};

export function rollbackMigration(paths: ZigrixPaths, params: { epoch: string; expectedAuthorityGeneration: number }): RollbackReport {
  validateExistingDestinationHierarchy(paths);
  ensureBaseState(paths);
  const authority = readAuthorityMarker(paths);
  const interruptedRollback = authority.state === 'corrupt_canonical'
    && authority.interruptedMarker?.authority === 'legacy'
    && authority.interruptedMarker.authorityGeneration === params.expectedAuthorityGeneration + 1
    && authority.interruptedMarker.epoch === params.epoch
    && authority.interruptedMarker.businessMutationGeneration === 0
    && typeof authority.interruptedMarker.rolledBackAt === 'string'
    ? authority.interruptedMarker
    : null;
  const canonicalMarker = authority.state === 'canonical' ? authority.marker : null;
  if (!canonicalMarker && !interruptedRollback) {
    throw new Error(`canonical authority required for rollback; observed ${authority.state}`);
  }
  if (canonicalMarker && (canonicalMarker.epoch !== params.epoch || canonicalMarker.authorityGeneration !== params.expectedAuthorityGeneration)) {
    throw new Error('rollback epoch or authority generation conflict');
  }
  if (canonicalMarker && canonicalMarker.businessMutationGeneration !== 0) {
    throw new Error('rollback_boundary_passed: canonical business mutation was recorded; roll forward only');
  }
  const rollbackSourceMarker = (canonicalMarker ?? interruptedRollback) as AuthorityMarker;
  const staged = stagedFromMarker(paths, rollbackSourceMarker);
  validateStagedMigration(paths, staged);
  const reportMarker = (canonicalMarker ?? {
    ...(interruptedRollback as AuthorityMarker),
    authority: 'goal-v1',
    authorityGeneration: params.expectedAuthorityGeneration,
    rolledBackAt: null,
  }) as AuthorityMarker;
  const rollbackSnapshot = snapshotFromStage(staged);
  const expectedRollbackReport = buildReport({
    paths,
    source: importSourceFromRoot(staged.manifest.sourceRoot),
    snapshot: rollbackSnapshot,
    staged,
    marker: reportMarker,
    idempotent: false,
  });
  const expectedBusiness = new Map(staged.manifest.businessEntries.map((entry) => [entry.destinationPath, entry.contentHash]));
  const validateEligibility = (): void => {
    try {
      validateDestinationSet(paths, staged.manifest, false);
    } catch (error) {
      throw new Error(`rollback_boundary_passed: complete migration destination validation failed; ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!expectedRollbackReport.ok) {
      throw new Error('rollback_boundary_passed: migration report parity is no longer valid');
    }
    try {
      persistAndVerifyReport(expectedRollbackReport, false);
    } catch (error) {
      throw new Error(`rollback_boundary_passed: durable migration report validation failed; ${error instanceof Error ? error.message : String(error)}`);
    }
    const canonicalFiles = [...collectFiles(paths.goalsDir), ...collectFiles(paths.dispatchAttemptsDir)];
    for (const filePath of canonicalFiles) {
      const relative = relativeWithin(paths.baseDir, filePath, 'canonical business record');
      const expectedHash = expectedBusiness.get(relative);
      if (!expectedHash || sha256(readBufferNoFollow(filePath, 'canonical business record')) !== expectedHash) throw new Error('rollback_boundary_passed: canonical business state changed; roll forward only');
    }
    if (canonicalFiles.length !== expectedBusiness.size) throw new Error('rollback_boundary_passed: canonical business state is incomplete; roll forward only');
  };
  const marker = rollbackCanonicalAuthority(paths, {
    expectedAuthorityGeneration: params.expectedAuthorityGeneration,
    expectedEpoch: params.epoch,
    expectedBusinessMutationGeneration: 0,
    rolledBackAt: interruptedRollback?.rolledBackAt ?? nowIso(),
    validateEligibility,
  });
  return { ok: true, action: 'migrate.rollback-orchestration', epoch: params.epoch, authorityGeneration: marker.authorityGeneration, rollback: { eligible: false, boundary: 'rolled_back_before_business_mutation', preservedCanonicalDiagnostics: true } };
}
