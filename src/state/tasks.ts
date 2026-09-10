import fs from 'node:fs';
import path from 'node:path';

import { appendEvent, loadEvents, nowIso } from './events.js';
import {
  withLegacyWriteAuthority,
  withLegacyWriteLease,
  type LegacyWriteLease,
} from './authority.js';
import { type ZigrixPaths } from './paths.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export type WorkPackage = {
  id: string;
  key: string;
  title: string;
  parallel: boolean;
};

export type ExecutionUnit = {
  id: string;
  title: string;
  kind: string;
  owner: string;
  workPackage: string;
  dependsOn: string[];
  parallel: boolean;
  status: string;
  dod: string;
  /** Optional only for persisted pre-plan compatibility; newly dispatched units always include it. */
  readonly requiredTests?: readonly [string, ...string[]];
};

export type ZigrixTask = {
  taskId: string;
  title: string;
  description: string;
  scale: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  requiredAgents: string[];
  workerSessions: Record<string, unknown>;
  projectDir?: string;
  requestedBy?: string;
  selectedAgents?: string[];
  workPackages?: WorkPackage[];
  executionUnits?: ExecutionUnit[];
  baselineRequiredAgents?: string[];
  candidateAgents?: string[];
  requiredRoles?: string[];
  optionalRoles?: string[];
  roleAgentMap?: Record<string, string[]>;
  orchestratorId?: string;
  qaAgentId?: string;
  orchestratorSessionKey?: string;
  orchestratorSessionId?: string;
  nextAction?: string;
  resumeHint?: string;
  staleReason?: string;
  staleReasons?: string[];
};

export type StaleReasonCode = 'stale_timeout' | 'session_dead' | 'missing_session_mapping';

export type SessionDiagnosis = {
  scope: 'orchestrator' | 'worker';
  agentId: string;
  sessionKey: string;
  sessionId: string | null;
  mappingSource: 'explicit' | 'parsed' | 'sessions_json' | 'none';
  state: 'active' | 'deleted' | 'missing';
  reason: 'session_dead' | 'missing_session_mapping' | null;
  activePath: string | null;
  deletedPath: string | null;
};

export type StaleTaskSummary = {
  taskId: string;
  title: string;
  updatedAt: string;
  hoursThreshold: number;
  timedOut: boolean;
  reason: string;
  reasonCode: StaleReasonCode;
  reasons: StaleReasonCode[];
  nextAction: string;
  resumeHint: string;
  reportLine: string;
  sessions: SessionDiagnosis[];
};

// ─── Paths / validation ─────────────────────────────────────────────────────

const TASK_ID_RE = /^(DEV|TEST|TASK)-(\d{8})-(\d{3})$/;
const TASK_PREFIX_RE = /^(DEV|TEST|TASK)$/;
const LEGACY_TASK_COMMIT_SCHEMA_VERSION = 1;

function assertTaskId(taskId: string): string {
  if (!TASK_ID_RE.test(taskId)) {
    throw new Error(`invalid taskId '${taskId}': expected DEV|TEST|TASK-YYYYMMDD-NNN`);
  }
  return taskId;
}

function assertTaskPrefix(prefix: string): string {
  if (!TASK_PREFIX_RE.test(prefix)) {
    throw new Error(`invalid task prefix '${prefix}': expected DEV, TEST, or TASK`);
  }
  return prefix;
}

function taskPath(paths: ZigrixPaths, taskId: string, suffix: string): string {
  const validatedTaskId = assertTaskId(taskId);
  const tasksDir = path.resolve(paths.tasksDir);
  const resolved = path.resolve(tasksDir, `${validatedTaskId}${suffix}`);
  const relative = path.relative(tasksDir, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`resolved task path escapes tasksDir: ${resolved}`);
  }
  return resolved;
}

function metaPath(paths: ZigrixPaths, taskId: string): string {
  return taskPath(paths, taskId, '.meta.json');
}

function specPath(paths: ZigrixPaths, taskId: string): string {
  return taskPath(paths, taskId, '.md');
}

/** Legacy flat JSON path (backward compat read) */
function legacyPath(paths: ZigrixPaths, taskId: string): string {
  return taskPath(paths, taskId, '.json');
}

export function resolveTaskPaths(paths: ZigrixPaths, taskId: string): {
  specPath: string;
  metaPath: string;
  legacyPath: string;
} {
  return {
    specPath: specPath(paths, taskId),
    metaPath: metaPath(paths, taskId),
    legacyPath: legacyPath(paths, taskId),
  };
}

function caseFoldPath(value: string): string {
  return path.resolve(value).normalize('NFC').toLowerCase();
}

function pathsOverlap(left: string, right: string): boolean {
  const foldedLeft = caseFoldPath(left);
  const foldedRight = caseFoldPath(right);
  return foldedLeft === foldedRight
    || foldedLeft.startsWith(`${foldedRight}${path.sep}`)
    || foldedRight.startsWith(`${foldedLeft}${path.sep}`);
}

function legacyAuthorityRoot(paths: ZigrixPaths): string {
  const baseRoot = path.resolve(paths.baseDir);
  if (path.resolve(paths.authorityMarkerFile) !== path.join(baseRoot, 'authority.json')) {
    throw new Error('legacy authority marker must be rooted at baseDir');
  }
  if (path.extname(path.resolve(paths.eventsFile)) !== '.jsonl') {
    throw new Error('legacy events target must be a JSONL file');
  }
  if (path.resolve(paths.locksDir) !== path.join(baseRoot, 'locks')) {
    throw new Error('legacy authority locksDir must be baseDir/locks');
  }
  if (path.resolve(paths.quarantineDir) !== path.join(baseRoot, 'quarantine')) {
    throw new Error('legacy authority quarantineDir must be baseDir/quarantine');
  }
  for (const [label, target] of [
    ['tasksDir', paths.tasksDir],
    ['evidenceDir', paths.evidenceDir],
    ['promptsDir', paths.promptsDir],
    ['runsDir', paths.runsDir],
    ['eventsFile', paths.eventsFile],
    ['indexFile', paths.indexFile],
    ['locksDir', paths.locksDir],
    ['quarantineDir', paths.quarantineDir],
  ] as const) {
    const foldedBaseRoot = caseFoldPath(baseRoot);
    const foldedTarget = caseFoldPath(target);
    if (foldedTarget === foldedBaseRoot || !foldedTarget.startsWith(`${foldedBaseRoot}${path.sep}`)) {
      throw new Error(`${label} must be canonically contained under legacy authority baseDir`);
    }
  }
  const legacyTargets = [
    ['tasksDir', paths.tasksDir],
    ['evidenceDir', paths.evidenceDir],
    ['promptsDir', paths.promptsDir],
    ['runsDir', paths.runsDir],
    ['eventsFile', paths.eventsFile],
    ['indexFile', paths.indexFile],
  ] as const;
  const protectedTargets = [
    'authority.json',
    'authority.json.witness',
    'locks',
    'quarantine',
    'goals',
    'event-sequencer',
    'ingress',
    'dispatch-attempts',
    'repositories',
    'worktrees',
    'journals',
    'snapshots',
  ].map((entry) => path.join(baseRoot, entry));
  for (const [legacyLabel, legacyTarget] of legacyTargets) {
    for (const protectedTarget of protectedTargets) {
      if (pathsOverlap(legacyTarget, protectedTarget)) {
        throw new Error(`legacy target overlaps protected authority/canonical state: ${legacyLabel}`);
      }
    }
  }
  for (let leftIndex = 0; leftIndex < legacyTargets.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < legacyTargets.length; rightIndex += 1) {
      const [leftLabel, leftTarget] = legacyTargets[leftIndex];
      const [rightLabel, rightTarget] = legacyTargets[rightIndex];
      if (pathsOverlap(leftTarget, rightTarget)) {
        throw new Error(`writable legacy targets overlap: ${leftLabel} and ${rightLabel}`);
      }
    }
  }
  return baseRoot;
}

function assertNoLegacySymlinkComponents(paths: ZigrixPaths, targets: readonly string[]): void {
  const baseRoot = legacyAuthorityRoot(paths);
  try {
    const rootMetadata = fs.lstatSync(baseRoot);
    if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
      throw new Error(`legacy authority baseDir must be a non-symlink directory: ${baseRoot}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return;
  }

  for (const target of targets) {
    const resolved = path.resolve(target);
    const relative = path.relative(baseRoot, resolved);
    if (relative === '') continue;
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`legacy target escapes authority baseDir: ${resolved}`);
    }
    let current = baseRoot;
    for (const component of relative.split(path.sep)) {
      current = path.join(current, component);
      try {
        const metadata = fs.lstatSync(current);
        if (metadata.isSymbolicLink()) {
          throw new Error(`legacy target contains a symlink component: ${current}`);
        }
        if (current !== resolved && !metadata.isDirectory()) {
          throw new Error(`legacy target ancestor is not a directory: ${current}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
  }
}

function isDarwinSystemRootAlias(candidate: string, root: string): boolean {
  if (process.platform !== 'darwin' || path.dirname(candidate) !== root) return false;
  try {
    return fs.realpathSync.native(candidate) === path.join(root, 'private', path.basename(candidate));
  } catch {
    return false;
  }
}

function assertRawPathHasNoSymlinkTraversal(value: string, label: string): void {
  const absolute = path.isAbsolute(value) ? value : path.join(process.cwd(), value);
  const root = path.parse(absolute).root;
  let current = root;
  for (const component of absolute.slice(root.length).split(path.sep)) {
    if (!component || component === '.') continue;
    if (component === '..') {
      current = path.dirname(current);
      continue;
    }
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink() && !isDarwinSystemRootAlias(current, root)) {
        throw new Error(`${label} contains a symlink component before canonicalization: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
}

function canonicalLegacyPaths(paths: ZigrixPaths): ZigrixPaths {
  for (const [label, value] of [
    ['baseDir', paths.baseDir],
    ['tasksDir', paths.tasksDir],
    ['evidenceDir', paths.evidenceDir],
    ['promptsDir', paths.promptsDir],
    ['runsDir', paths.runsDir],
    ['eventsFile', paths.eventsFile],
    ['indexFile', paths.indexFile],
    ['locksDir', paths.locksDir],
    ['quarantineDir', paths.quarantineDir],
    ['authorityMarkerFile', paths.authorityMarkerFile],
  ] as const) {
    assertRawPathHasNoSymlinkTraversal(value, label);
  }
  const canonical = {
    ...paths,
    baseDir: path.resolve(paths.baseDir),
    tasksDir: path.resolve(paths.tasksDir),
    evidenceDir: path.resolve(paths.evidenceDir),
    promptsDir: path.resolve(paths.promptsDir),
    runsDir: path.resolve(paths.runsDir),
    eventsFile: path.resolve(paths.eventsFile),
    indexFile: path.resolve(paths.indexFile),
    locksDir: path.resolve(paths.locksDir),
    quarantineDir: path.resolve(paths.quarantineDir),
    authorityMarkerFile: path.resolve(paths.authorityMarkerFile),
  };
  assertNoLegacySymlinkComponents(canonical, [
    canonical.tasksDir,
    canonical.evidenceDir,
    canonical.promptsDir,
    canonical.runsDir,
    canonical.eventsFile,
    canonical.indexFile,
    canonical.locksDir,
    canonical.quarantineDir,
  ]);
  return canonical;
}

function assertLegacyTargets(paths: ZigrixPaths): void {
  canonicalLegacyPaths(paths);
}

function assertTaskDirectoryForWrite(paths: ZigrixPaths): void {
  assertLegacyTargets(paths);
  const tasksDir = path.resolve(paths.tasksDir);
  let metadata: fs.Stats;
  try {
    metadata = fs.lstatSync(tasksDir);
  } catch (error) {
    throw new Error(
      `task directory validation failed for ${tasksDir}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`task directory validation failed for ${tasksDir}: expected a non-symlink directory`);
  }
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function expectString(record: Record<string, unknown>, key: string, location: string, optional = false): void {
  if (optional && !hasOwn(record, key)) return;
  if (typeof record[key] !== 'string') {
    throw new Error(`invalid task JSON at ${location}: ${key} must be a string`);
  }
}

function expectCanonicalIsoTimestamp(value: unknown, key: string, location: string): number {
  if (typeof value !== 'string') {
    throw new Error(`invalid task JSON at ${location}: ${key} must be a string`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    throw new Error(`invalid task JSON at ${location}: ${key} must be a canonical ISO timestamp`);
  }
  return milliseconds;
}

function expectStringArray(record: Record<string, unknown>, key: string, location: string, optional = false): void {
  if (optional && !hasOwn(record, key)) return;
  const value = record[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new Error(`invalid task JSON at ${location}: ${key} must be an array of strings`);
  }
}

function expectRecord(record: Record<string, unknown>, key: string, location: string, optional = false): Record<string, unknown> | null {
  if (optional && !hasOwn(record, key)) return null;
  const value = record[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid task JSON at ${location}: ${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function validateWorkPackage(value: unknown, location: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid task JSON at ${location}: work package must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of ['id', 'key', 'title']) expectString(record, key, location);
  if (typeof record.parallel !== 'boolean') {
    throw new Error(`invalid task JSON at ${location}: parallel must be a boolean`);
  }
}

function validateExecutionUnit(value: unknown, location: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`invalid task JSON at ${location}: execution unit must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of ['id', 'title', 'kind', 'owner', 'workPackage', 'status', 'dod']) {
    expectString(record, key, location);
  }
  expectStringArray(record, 'dependsOn', location);
  if (hasOwn(record, 'requiredTests')) {
    expectStringArray(record, 'requiredTests', location);
    if ((record.requiredTests as unknown[]).length === 0) {
      throw new Error(`invalid task JSON at ${location}: requiredTests must not be empty`);
    }
  }
  if (typeof record.parallel !== 'boolean') {
    throw new Error(`invalid task JSON at ${location}: parallel must be a boolean`);
  }
}

function validateTask(value: Record<string, unknown>, expectedTaskId: string, location: string): ZigrixTask {
  for (const key of ['taskId', 'title', 'description', 'scale', 'status']) {
    expectString(value, key, location);
  }
  const createdAt = expectCanonicalIsoTimestamp(value.createdAt, 'createdAt', location);
  const updatedAt = expectCanonicalIsoTimestamp(value.updatedAt, 'updatedAt', location);
  if (updatedAt < createdAt) {
    throw new Error(`invalid task JSON at ${location}: updatedAt must not precede createdAt`);
  }
  assertTaskId(value.taskId as string);
  if (value.taskId !== expectedTaskId) {
    throw new Error(
      `invalid task JSON at ${location}: taskId '${String(value.taskId)}' does not match filename taskId '${expectedTaskId}'`,
    );
  }
  expectStringArray(value, 'requiredAgents', location);
  expectRecord(value, 'workerSessions', location);

  for (const key of [
    'projectDir',
    'requestedBy',
    'orchestratorId',
    'qaAgentId',
    'orchestratorSessionKey',
    'orchestratorSessionId',
    'nextAction',
    'resumeHint',
    'staleReason',
  ]) {
    expectString(value, key, location, true);
  }
  for (const key of [
    'selectedAgents',
    'baselineRequiredAgents',
    'candidateAgents',
    'requiredRoles',
    'optionalRoles',
    'staleReasons',
  ]) {
    expectStringArray(value, key, location, true);
  }

  if (hasOwn(value, 'roleAgentMap')) {
    const roleAgentMap = expectRecord(value, 'roleAgentMap', location) as Record<string, unknown>;
    for (const [role, agentIds] of Object.entries(roleAgentMap)) {
      if (!Array.isArray(agentIds) || agentIds.some((agentId) => typeof agentId !== 'string')) {
        throw new Error(`invalid task JSON at ${location}: roleAgentMap.${role} must be an array of strings`);
      }
    }
  }
  if (hasOwn(value, 'workPackages')) {
    if (!Array.isArray(value.workPackages)) {
      throw new Error(`invalid task JSON at ${location}: workPackages must be an array`);
    }
    value.workPackages.forEach((entry, index) => validateWorkPackage(entry, `${location}.workPackages[${index}]`));
  }
  if (hasOwn(value, 'executionUnits')) {
    if (!Array.isArray(value.executionUnits)) {
      throw new Error(`invalid task JSON at ${location}: executionUnits must be an array`);
    }
    value.executionUnits.forEach((entry, index) => validateExecutionUnit(entry, `${location}.executionUnits[${index}]`));
  }

  return value as ZigrixTask;
}

function jsonRoundTripTask(task: ZigrixTask, location: string): ZigrixTask {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(task);
  } catch (error) {
    throw new Error(
      `invalid task JSON at ${location}: task must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (serialized === undefined) {
    throw new Error(`invalid task JSON at ${location}: task must serialize to an object`);
  }
  const parsed = JSON.parse(serialized) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid task JSON at ${location}: task must serialize to an object`);
  }
  return validateTask(parsed as Record<string, unknown>, task.taskId, location);
}

// ─── Read helpers ───────────────────────────────────────────────────────────

function readJson(filePath: string, expectedTaskId: string): ZigrixTask | null {
  let metadata: fs.Stats;
  try {
    metadata = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(
      `task JSON read failed for ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!metadata.isFile()) {
    throw new Error(`task JSON read failed for ${filePath}: expected a regular file`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(
      `task JSON read failed for ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`wrong-shape task JSON at ${filePath}: expected an object`);
  }
  return validateTask(parsed as Record<string, unknown>, expectedTaskId, filePath);
}

function committedTaskSnapshots(paths: ZigrixPaths): Map<string, ZigrixTask> {
  const snapshots = new Map<string, ZigrixTask>();
  try {
    fs.lstatSync(paths.baseDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return snapshots;
    throw error;
  }
  const committedAtByTask = new Map<string, number>();
  for (const [index, event] of loadEvents(paths.eventsFile).entries()) {
    const commit = event.legacyTaskCommit;
    if (commit === undefined) continue;
    const location = `${paths.eventsFile}:${index + 1}.legacyTaskCommit`;
    if (commit === null || typeof commit !== 'object' || Array.isArray(commit)) {
      throw new Error(`invalid legacy task commit at ${location}: expected an object`);
    }
    const record = commit as Record<string, unknown>;
    if (record.schemaVersion !== LEGACY_TASK_COMMIT_SCHEMA_VERSION) {
      throw new Error(`invalid legacy task commit at ${location}: unsupported commit envelope`);
    }
    const committedAt = expectCanonicalIsoTimestamp(record.committedAt, 'committedAt', location);
    if (record.task === null || typeof record.task !== 'object' || Array.isArray(record.task)) {
      throw new Error(`invalid legacy task commit at ${location}: task must be an object`);
    }
    const taskRecord = record.task as Record<string, unknown>;
    const embeddedTaskId = typeof taskRecord.taskId === 'string' ? assertTaskId(taskRecord.taskId) : '';
    const eventTaskId = typeof event.taskId === 'string' ? assertTaskId(event.taskId) : '';
    if (eventTaskId !== embeddedTaskId) {
      throw new Error(`invalid legacy task commit at ${location}: event taskId must match embedded taskId`);
    }
    const task = validateTask(taskRecord, embeddedTaskId, location);
    if (record.committedAt !== task.updatedAt) {
      throw new Error(`invalid legacy task commit at ${location}: committedAt must equal task.updatedAt`);
    }
    const previousCommittedAt = committedAtByTask.get(task.taskId);
    if (previousCommittedAt !== undefined && committedAt <= previousCommittedAt) {
      throw new Error(`invalid legacy task commit at ${location}: commits must be strictly monotonic per task`);
    }
    committedAtByTask.set(task.taskId, committedAt);
    snapshots.set(task.taskId, task);
  }
  return snapshots;
}

// ─── Task ID generation ─────────────────────────────────────────────────────

export function nextTaskId(paths: ZigrixPaths, prefix = 'DEV'): string {
  const validatedPrefix = assertTaskPrefix(prefix);
  const today = nowIso().slice(0, 10).replaceAll('-', '');
  const idPrefix = `${validatedPrefix}-${today}-`;
  let maxN = 0;
  for (const task of listTasks(paths)) {
    const match = TASK_ID_RE.exec(task.taskId);
    if (match && task.taskId.startsWith(idPrefix)) {
      maxN = Math.max(maxN, Number(match[3]));
    }
  }
  return `${idPrefix}${String(maxN + 1).padStart(3, '0')}`;
}

// ─── Spec template ──────────────────────────────────────────────────────────

function renderSpecMd(task: ZigrixTask): string {
  return [
    '# Task Spec',
    '',
    '## 0) Task Metadata',
    `- Task ID: \`${task.taskId}\``,
    `- Title: ${task.title}`,
    `- Scale: \`${task.scale}\``,
    `- Status: \`${task.status}\``,
    `- Created: ${task.createdAt}`,
    task.requestedBy ? `- Requested by: ${task.requestedBy}` : null,
    task.projectDir ? `- Project dir: ${task.projectDir}` : null,
    `- Meta: \`${task.taskId}.meta.json\``,
    '',
    '## Spec Rule',
    '- `normal|risky|large`: 이 문서 작성/갱신 완료 전 작업 진행 금지',
    '- `simple`: 요약형 허용, 문서 파일은 반드시 생성',
    '- 사람용 문서. 기계용 정보는 `.meta.json` 우선.',
    '',
    '## 1) Scope',
    '### In-Scope',
    task.description,
    '',
    '### Out-of-Scope',
    '- (TBD)',
    '',
    '## 2) Orchestration Plan',
    `- Required agents: ${task.requiredAgents.join(', ') || '(none)'}`,
    task.selectedAgents?.length ? `- Selected agents: ${task.selectedAgents.join(', ')}` : null,
    '',
    '## 3) Notes',
    '- (TBD)',
    '',
  ].filter((line) => line !== null).join('\n');
}

function nextMutationTimestamp(previous?: string): string {
  const now = Date.now();
  const previousMillis = previous ? Date.parse(previous) : Number.NaN;
  return new Date(Number.isFinite(previousMillis) && previousMillis >= now ? previousMillis + 1 : now)
    .toISOString();
}

// ─── Save / Load ────────────────────────────────────────────────────────────

function ensureLegacyStateUnlocked(paths: ZigrixPaths): void {
  assertLegacyTargets(paths);
  const directories = [
    path.resolve(paths.baseDir),
    path.resolve(paths.tasksDir),
    path.resolve(paths.evidenceDir),
    path.resolve(paths.promptsDir),
    path.resolve(paths.runsDir),
    path.resolve(paths.locksDir),
    path.resolve(paths.quarantineDir),
    path.dirname(path.resolve(paths.indexFile)),
  ];
  for (const directory of directories) {
    fs.mkdirSync(directory, { recursive: true });
    assertNoLegacySymlinkComponents(paths, [directory]);
    const metadata = fs.lstatSync(directory);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error(`legacy state directory must be a non-symlink directory: ${directory}`);
    }
  }
  assertTaskDirectoryForWrite(paths);
}

function writeFileAtomic(filePath: string, contents: string): void {
  const parent = path.dirname(filePath);
  const existing = (() => {
    try {
      return fs.lstatSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  })();
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`refusing to replace non-regular task state file: ${filePath}`);
  }

  const tempPath = path.join(
    parent,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
      0o600,
    );
    fs.writeFileSync(descriptor, contents, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(tempPath, filePath);
    const directoryDescriptor = fs.openSync(parent, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== null) fs.closeSync(descriptor);
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Preserve the primary write error.
    }
    throw error;
  }
}

function writeSpecIfMissing(paths: ZigrixPaths, task: ZigrixTask): void {
  const filePath = specPath(paths, task.taskId);
  try {
    const existing = fs.lstatSync(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`task specification must be a regular file: ${filePath}`);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const parent = path.dirname(filePath);
  const tempPath = path.join(
    parent,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  let descriptor: number | null = null;
  let published = false;
  try {
    descriptor = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
      0o600,
    );
    fs.writeFileSync(descriptor, renderSpecMd(task), 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    try {
      fs.linkSync(tempPath, filePath);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = fs.lstatSync(filePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`task specification must be a regular file: ${filePath}`);
      }
    }
    fs.rmSync(tempPath, { force: true });
    const directoryDescriptor = fs.openSync(parent, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (descriptor !== null) fs.closeSync(descriptor);
    try {
      fs.rmSync(tempPath, { force: true });
      if (published) fs.rmSync(filePath, { force: true });
    } catch {
      // Preserve the primary publication error; replay will retry a missing spec.
    }
    throw error;
  }
}

function projectTaskUnlocked(paths: ZigrixPaths, task: ZigrixTask): void {
  assertTaskDirectoryForWrite(paths);
  validateTask(task as unknown as Record<string, unknown>, task.taskId, `task ${task.taskId}`);
  writeFileAtomic(metaPath(paths, task.taskId), `${JSON.stringify(task, null, 2)}\n`);
  writeSpecIfMissing(paths, task);
}

function saveTaskUnlocked(paths: ZigrixPaths, task: ZigrixTask, legacyWriteLease: LegacyWriteLease): ZigrixTask {
  ensureLegacyStateUnlocked(paths);
  assertTaskId(task.taskId);
  validateTask(task as unknown as Record<string, unknown>, task.taskId, `task ${task.taskId}`);
  commitTaskMutationUnlocked(
    paths,
    task,
    { event: 'task_saved', status: task.status },
    legacyWriteLease,
  );
  return task;
}

export function saveTask(
  paths: ZigrixPaths,
  task: ZigrixTask,
  legacyWriteLease?: LegacyWriteLease,
): ZigrixTask {
  assertTaskId(task.taskId);
  validateTask(task as unknown as Record<string, unknown>, task.taskId, `task ${task.taskId}`);
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteLease(
    canonicalPaths,
    legacyWriteLease,
    (activeLease) => saveTaskUnlocked(canonicalLegacyPaths(canonicalPaths), task, activeLease),
  );
}

function loadProjectedTask(paths: ZigrixPaths, taskId: string): ZigrixTask | null {
  const meta = readJson(metaPath(paths, taskId), taskId);
  if (meta !== null) return meta;
  return readJson(legacyPath(paths, taskId), taskId);
}

export function loadTask(paths: ZigrixPaths, taskId: string): ZigrixTask | null {
  const validatedTaskId = assertTaskId(taskId);
  paths = canonicalLegacyPaths(paths);
  const projected = loadProjectedTask(paths, validatedTaskId);
  const committed = committedTaskSnapshots(paths).get(validatedTaskId) ?? null;
  if (!committed) return projected;
  if (!projected || committed.updatedAt >= projected.updatedAt) return committed;
  return projected;
}

function discoverProjectedTaskIds(paths: ZigrixPaths): string[] {
  let metadata: fs.Stats;
  try {
    metadata = fs.lstatSync(paths.tasksDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`task directory read failed for ${paths.tasksDir}: expected a non-symlink directory`);
  }

  return fs.readdirSync(paths.tasksDir).flatMap((name) => {
    const matched = /^(.*?)(?:\.meta)?\.json$/.exec(name);
    return matched && TASK_ID_RE.test(matched[1]) ? [matched[1]] : [];
  });
}

export function listTasks(paths: ZigrixPaths): ZigrixTask[] {
  paths = canonicalLegacyPaths(paths);
  const committed = committedTaskSnapshots(paths);
  const taskIds = new Set([...discoverProjectedTaskIds(paths), ...committed.keys()]);
  const tasks: ZigrixTask[] = [];
  for (const taskId of [...taskIds].sort()) {
    const projected = loadProjectedTask(paths, taskId);
    const snapshot = committed.get(taskId);
    const task = snapshot && (!projected || snapshot.updatedAt >= projected.updatedAt)
      ? snapshot
      : projected;
    if (task) tasks.push(task);
  }
  return tasks;
}

// ─── Events ─────────────────────────────────────────────────────────────────

export function listTaskEvents(paths: ZigrixPaths, taskId?: string): Array<Record<string, unknown>> {
  const canonicalPaths = canonicalLegacyPaths(paths);
  const rows = loadEvents(canonicalPaths.eventsFile);
  if (taskId === undefined) return rows;
  const validatedTaskId = assertTaskId(taskId);
  return rows.filter((row) => String(row.taskId ?? '') === validatedTaskId);
}

function commitTaskMutationUnlocked(
  paths: ZigrixPaths,
  task: ZigrixTask,
  event: Record<string, unknown>,
  legacyWriteLease: LegacyWriteLease,
  rebuild = true,
): Record<string, unknown> {
  const committedAt = nextMutationTimestamp(task.updatedAt);
  task.updatedAt = committedAt;
  const stableTask = jsonRoundTripTask(task, `task ${task.taskId}`);
  if (stableTask.updatedAt !== committedAt) {
    throw new Error(`invalid task JSON at task ${task.taskId}: serialized updatedAt must equal committedAt`);
  }

  const committedEvent = appendEvent(paths.eventsFile, {
    ...event,
    taskId: stableTask.taskId,
    legacyTaskCommit: {
      schemaVersion: LEGACY_TASK_COMMIT_SCHEMA_VERSION,
      committedAt,
      task: stableTask,
    },
  }, legacyWriteLease);

  // The event is the replayable commit point. Task and index are projections.
  Object.assign(task, stableTask);
  projectTaskUnlocked(paths, stableTask);
  if (rebuild) rebuildIndexUnlocked(paths, false);
  return committedEvent;
}

// ─── Create ─────────────────────────────────────────────────────────────────

export function createTask(paths: ZigrixPaths, params: {
  title: string;
  description: string;
  scale?: string;
  requiredAgents?: string[];
  projectDir?: string;
  requestedBy?: string;
  prefix?: string;
}): ZigrixTask {
  const prefix = assertTaskPrefix(params.prefix ?? 'DEV');
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    ensureLegacyStateUnlocked(activePaths);
    const task: ZigrixTask = {
      taskId: nextTaskId(activePaths, prefix),
      title: params.title,
      description: params.description,
      scale: params.scale ?? 'normal',
      status: 'OPEN',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      requiredAgents: [...(params.requiredAgents ?? [])],
      workerSessions: {},
      ...(params.projectDir ? { projectDir: params.projectDir } : {}),
      ...(params.requestedBy ? { requestedBy: params.requestedBy } : {}),
    };
    commitTaskMutationUnlocked(activePaths, task, {
      event: 'task_created',
      status: 'OPEN',
      title: task.title,
      scale: task.scale,
      payload: { requiredAgents: task.requiredAgents, projectDir: params.projectDir ?? null },
    }, legacyWriteLease);
    return task;
  });
}

// ─── Status transitions ─────────────────────────────────────────────────────

export function updateTaskStatus(paths: ZigrixPaths, taskId: string, status: string): ZigrixTask | null {
  const validatedTaskId = assertTaskId(taskId);
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    ensureLegacyStateUnlocked(activePaths);
    const task = loadTask(activePaths, validatedTaskId);
    if (!task) return null;
    task.status = status;
    commitTaskMutationUnlocked(
      activePaths,
      task,
      { event: 'task_status_changed', status },
      legacyWriteLease,
    );
    return task;
  });
}

export function bindOrchestratorSession(paths: ZigrixPaths, params: {
  taskId: string;
  agentId: string;
  sessionKey: string;
  sessionId?: string;
}): Record<string, unknown> | null {
  const taskId = assertTaskId(params.taskId);
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    ensureLegacyStateUnlocked(activePaths);
    const task = loadTask(activePaths, taskId);
    if (!task) return null;

    const parsed = parseAgentSubagentSessionKey(params.sessionKey);
    if (parsed && parsed.agentId !== params.agentId) {
      throw new Error(
        `orchestrator bind validation failed: sessionKey belongs to '${parsed.agentId}', expected '${params.agentId}'`,
      );
    }

    const resolvedSessionId = params.sessionId ?? parsed?.sessionId ?? null;
    task.orchestratorId = params.agentId;
    task.orchestratorSessionKey = params.sessionKey;
    if (resolvedSessionId) {
      task.orchestratorSessionId = resolvedSessionId;
    } else {
      delete task.orchestratorSessionId;
    }
    commitTaskMutationUnlocked(activePaths, task, {
      event: 'orchestrator_bound',
      phase: 'dispatch',
      actor: 'zigrix',
      targetAgent: params.agentId,
      status: task.status,
      sessionKey: params.sessionKey,
      sessionId: resolvedSessionId,
      payload: { agentId: params.agentId },
    }, legacyWriteLease);
    return {
      ok: true,
      taskId,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: resolvedSessionId,
      status: task.status,
    };
  });
}

export function recordTaskProgress(paths: ZigrixPaths, params: {
  taskId: string;
  actor: string;
  message: string;
  unitId?: string;
  workPackage?: string;
}): Record<string, unknown> | null {
  const taskId = assertTaskId(params.taskId);
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    ensureLegacyStateUnlocked(activePaths);
    const task = loadTask(activePaths, taskId);
    if (!task) return null;
    const event = commitTaskMutationUnlocked(activePaths, task, {
      event: 'progress_report',
      phase: 'execution',
      actor: params.actor,
      payload: {
        message: params.message,
        unitId: params.unitId,
        workPackage: params.workPackage,
      },
    }, legacyWriteLease);
    return event;
  });
}

// ─── Stale policy ───────────────────────────────────────────────────────────

type StalePolicyOptions = {
  agentsStateDir?: string | null;
  fallbackReason?: string;
};

type TaskSessionRef = {
  scope: 'orchestrator' | 'worker';
  agentId: string;
  sessionKey: string;
  sessionId: string | null;
};

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function parseAgentSubagentSessionKey(sessionKey: string): { agentId: string; sessionId: string } | null {
  const matched = sessionKey.match(/^agent:([^:]+):subagent:([^:\s]+)$/);
  if (!matched) return null;
  return { agentId: matched[1], sessionId: matched[2] };
}

function resolveSessionIdFromSessionsJson(agentsStateDir: string, agentId: string, sessionKey: string): string | null {
  try {
    const sessionsJsonPath = path.join(agentsStateDir, agentId, 'sessions', 'sessions.json');
    const raw = JSON.parse(fs.readFileSync(sessionsJsonPath, 'utf8')) as Record<string, unknown>;
    const entry = raw[sessionKey];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    return toNonEmptyString((entry as Record<string, unknown>).sessionId);
  } catch {
    return null;
  }
}

function listDeletedSessionPaths(agentsStateDir: string, agentId: string, sessionId: string): string[] {
  const sessionsDir = path.join(agentsStateDir, agentId, 'sessions');
  if (!fs.existsSync(sessionsDir)) return [];
  const prefix = `${sessionId}.jsonl.deleted.`;
  try {
    return fs.readdirSync(sessionsDir)
      .filter((name) => name.startsWith(prefix))
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(sessionsDir, name));
  } catch {
    return [];
  }
}

function collectTaskSessionRefs(task: ZigrixTask): TaskSessionRef[] {
  const refs: TaskSessionRef[] = [];

  if (task.orchestratorSessionKey && task.orchestratorId) {
    refs.push({
      scope: 'orchestrator',
      agentId: task.orchestratorId,
      sessionKey: task.orchestratorSessionKey,
      sessionId: task.orchestratorSessionId ?? null,
    });
  }

  for (const [agentId, raw] of Object.entries(task.workerSessions ?? {})) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const data = raw as Record<string, unknown>;
    const sessionKey = toNonEmptyString(data.sessionKey);
    if (!sessionKey) continue;
    refs.push({
      scope: 'worker',
      agentId,
      sessionKey,
      sessionId: toNonEmptyString(data.sessionId),
    });
  }

  return refs;
}

function diagnoseTaskSessions(task: ZigrixTask, agentsStateDir?: string | null): SessionDiagnosis[] {
  if (!agentsStateDir) return [];

  return collectTaskSessionRefs(task).map((ref) => {
    const parsed = parseAgentSubagentSessionKey(ref.sessionKey);
    const agentId = parsed?.agentId ?? ref.agentId;

    let resolvedSessionId = ref.sessionId;
    let mappingSource: SessionDiagnosis['mappingSource'] = ref.sessionId ? 'explicit' : 'none';

    if (!resolvedSessionId && parsed) {
      resolvedSessionId = parsed.sessionId;
      mappingSource = 'parsed';
    }

    if (!resolvedSessionId) {
      const mappedSessionId = resolveSessionIdFromSessionsJson(agentsStateDir, agentId, ref.sessionKey);
      if (mappedSessionId) {
        resolvedSessionId = mappedSessionId;
        mappingSource = 'sessions_json';
      }
    }

    if (!resolvedSessionId) {
      return {
        scope: ref.scope,
        agentId,
        sessionKey: ref.sessionKey,
        sessionId: null,
        mappingSource,
        state: 'missing',
        reason: 'missing_session_mapping',
        activePath: null,
        deletedPath: null,
      };
    }

    const activePath = path.join(agentsStateDir, agentId, 'sessions', `${resolvedSessionId}.jsonl`);
    if (fs.existsSync(activePath)) {
      return {
        scope: ref.scope,
        agentId,
        sessionKey: ref.sessionKey,
        sessionId: resolvedSessionId,
        mappingSource,
        state: 'active',
        reason: null,
        activePath,
        deletedPath: null,
      };
    }

    const deletedPaths = listDeletedSessionPaths(agentsStateDir, agentId, resolvedSessionId);
    if (deletedPaths.length > 0) {
      return {
        scope: ref.scope,
        agentId,
        sessionKey: ref.sessionKey,
        sessionId: resolvedSessionId,
        mappingSource,
        state: 'deleted',
        reason: 'session_dead',
        activePath: null,
        deletedPath: deletedPaths[0],
      };
    }

    return {
      scope: ref.scope,
      agentId,
      sessionKey: ref.sessionKey,
      sessionId: resolvedSessionId,
      mappingSource,
      state: 'missing',
      reason: null,
      activePath: null,
      deletedPath: null,
    };
  });
}

function joinUniqueAgentIds(diagnoses: SessionDiagnosis[], reason: SessionDiagnosis['reason']): string {
  const agentIds = Array.from(new Set(diagnoses.filter((item) => item.reason === reason).map((item) => item.agentId)));
  return agentIds.join(', ') || 'unknown-agent';
}

function buildStaleGuidance(task: ZigrixTask, reasonCode: StaleReasonCode, hours: number, diagnoses: SessionDiagnosis[]): {
  reason: string;
  nextAction: string;
  resumeHint: string;
  reportLine: string;
} {
  if (reasonCode === 'session_dead') {
    const agents = joinUniqueAgentIds(diagnoses, 'session_dead');
    return {
      reason: 'session_dead',
      nextAction: `respawn the deleted OpenClaw session for ${agents} and re-register it before resuming ${task.taskId}`,
      resumeHint: `start a fresh session for ${agents}, then update zigrix with the new session key/sessionId before continuing the blocked task`,
      reportLine: `${task.taskId}: BLOCKED session_dead (${agents})`,
    };
  }

  if (reasonCode === 'missing_session_mapping') {
    const agents = joinUniqueAgentIds(diagnoses, 'missing_session_mapping');
    return {
      reason: 'missing_session_mapping',
      nextAction: `repair or re-register the missing session mapping for ${agents} before resuming ${task.taskId}`,
      resumeHint: `re-run worker/orchestrator registration with --session-key and --session-id so zigrix can resolve the backing OpenClaw session`,
      reportLine: `${task.taskId}: BLOCKED missing_session_mapping (${agents})`,
    };
  }

  return {
    reason: 'stale_timeout',
    nextAction: `inspect the latest progress for ${task.taskId} and either report, refresh progress, or respawn the worker after ${hours}h of inactivity`,
    resumeHint: 'check task status/events/evidence, then continue with a fresh worker registration if the original session is no longer active',
    reportLine: `${task.taskId}: BLOCKED stale_timeout (> ${hours}h)`, 
  };
}

function buildStaleTaskSummary(task: ZigrixTask, hours: number, agentsStateDir?: string | null, fallbackReason = 'stale_timeout'): StaleTaskSummary | null {
  const cutoff = Date.now() - hours * 3600 * 1000;
  const timedOut = Date.parse(task.updatedAt) < cutoff;
  const diagnoses = diagnoseTaskSessions(task, agentsStateDir);
  const hasDeletedSession = diagnoses.some((item) => item.reason === 'session_dead');
  const hasMissingMapping = diagnoses.some((item) => item.reason === 'missing_session_mapping');

  if (!hasDeletedSession && !timedOut) return null;

  const reasons = new Set<StaleReasonCode>();
  if (timedOut) reasons.add('stale_timeout');
  if (hasDeletedSession) reasons.add('session_dead');
  if (hasMissingMapping) reasons.add('missing_session_mapping');

  const reasonCode: StaleReasonCode = hasDeletedSession
    ? 'session_dead'
    : hasMissingMapping && timedOut
      ? 'missing_session_mapping'
      : 'stale_timeout';

  const guidance = buildStaleGuidance(task, reasonCode, hours, diagnoses);
  const reason = reasonCode === 'stale_timeout' ? fallbackReason : guidance.reason;

  return {
    taskId: task.taskId,
    title: task.title,
    updatedAt: task.updatedAt,
    hoursThreshold: hours,
    timedOut,
    reason,
    reasonCode,
    reasons: Array.from(reasons),
    nextAction: guidance.nextAction,
    resumeHint: guidance.resumeHint,
    reportLine: guidance.reportLine,
    sessions: diagnoses,
  };
}

export function findStaleTasks(paths: ZigrixPaths, hours = 24, options: StalePolicyOptions = {}): StaleTaskSummary[] {
  return listTasks(paths)
    .filter((task) => task.status === 'IN_PROGRESS')
    .map((task) => buildStaleTaskSummary(task, hours, options.agentsStateDir, options.fallbackReason ?? 'stale_timeout'))
    .filter((task): task is StaleTaskSummary => task !== null);
}

export function applyStalePolicy(paths: ZigrixPaths, hours = 24, reason = 'stale_timeout', options: StalePolicyOptions = {}): Record<string, unknown> {
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    ensureLegacyStateUnlocked(activePaths);
    const staleTasks = findStaleTasks(activePaths, hours, { ...options, fallbackReason: reason });
    const changed = staleTasks.map((summary) => {
      const task = loadTask(activePaths, summary.taskId);
      if (!task) return null;

      task.status = 'BLOCKED';
      task.nextAction = summary.nextAction;
      task.resumeHint = summary.resumeHint;
      task.staleReason = summary.reasonCode;
      task.staleReasons = summary.reasons;

      const event = commitTaskMutationUnlocked(activePaths, task, {
        event: 'task_blocked',
        phase: 'recovery',
        actor: 'zigrix',
        status: 'BLOCKED',
        payload: {
          reason: summary.reason,
          reasonCode: summary.reasonCode,
          reasons: summary.reasons,
          previousStatus: 'IN_PROGRESS',
          hoursThreshold: hours,
          timedOut: summary.timedOut,
          nextAction: summary.nextAction,
          resumeHint: summary.resumeHint,
          reportLine: summary.reportLine,
          sessions: summary.sessions,
        },
      }, legacyWriteLease, false);

      return {
        taskId: task.taskId,
        reason: summary.reason,
        reasonCode: summary.reasonCode,
        reasons: summary.reasons,
        nextAction: summary.nextAction,
        resumeHint: summary.resumeHint,
        reportLine: summary.reportLine,
        sessions: summary.sessions,
        event,
      };
    }).filter((item): item is NonNullable<typeof item> => item !== null);

    rebuildIndexUnlocked(activePaths, false);
    return { ok: true, hours, requestedReason: reason, count: changed.length, changed };
  });
}

// ─── Index ──────────────────────────────────────────────────────────────────

function rebuildIndexUnlocked(paths: ZigrixPaths, materialize = true): Record<string, unknown> {
  ensureLegacyStateUnlocked(paths);
  if (materialize) {
    for (const task of committedTaskSnapshots(paths).values()) {
      const projected = loadProjectedTask(paths, task.taskId);
      if (!projected || task.updatedAt >= projected.updatedAt) projectTaskUnlocked(paths, task);
    }
  }
  const tasks = listTasks(paths);
  const events = loadEvents(paths.eventsFile);
  const activeStatuses = new Set(['OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE_PENDING_REPORT']);
  const statusBuckets: Record<string, string[]> = {};
  const taskSummaries: Record<string, Record<string, unknown>> = {};
  const activeTasks: Record<string, Record<string, unknown>> = {};

  for (const task of tasks) {
    statusBuckets[task.status] ??= [];
    statusBuckets[task.status].push(task.taskId);
    const summary = {
      title: task.title,
      status: task.status,
      scale: task.scale,
      requiredAgents: task.requiredAgents,
      projectDir: task.projectDir ?? null,
      updatedAt: task.updatedAt,
    };
    taskSummaries[task.taskId] = summary;
    if (activeStatuses.has(task.status)) activeTasks[task.taskId] = summary;
  }

  const index = {
    version: '2.0',
    updatedAt: nowIso(),
    policy: {
      sourceOfTruth: 'tasks.jsonl',
      projection: 'index.json',
      qaRequiredForAllScales: true,
    },
    counts: { tasks: tasks.length, events: events.length },
    statusBuckets,
    activeTasks,
    taskSummaries,
  };
  writeFileAtomic(paths.indexFile, `${JSON.stringify(index, null, 2)}\n`);
  return index;
}

export function rebuildIndex(
  paths: ZigrixPaths,
  legacyWriteLease?: LegacyWriteLease,
): Record<string, unknown> {
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteLease(
    canonicalPaths,
    legacyWriteLease,
    () => rebuildIndexUnlocked(canonicalLegacyPaths(canonicalPaths)),
  );
}

/** Initializes all retained legacy state and its index under one authority fence. */
export function initializeLegacyState(
  paths: ZigrixPaths,
  legacyWriteLease?: LegacyWriteLease,
): Record<string, unknown> {
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteLease(
    canonicalPaths,
    legacyWriteLease,
    () => rebuildIndexUnlocked(canonicalLegacyPaths(canonicalPaths)),
  );
}

export function resetLegacyState(paths: ZigrixPaths): Record<string, unknown> {
  const canonicalPaths = canonicalLegacyPaths(paths);
  return withLegacyWriteAuthority(canonicalPaths, (legacyWriteLease) => {
    const activePaths = canonicalLegacyPaths(canonicalPaths);
    for (const dir of [
      activePaths.tasksDir,
      activePaths.evidenceDir,
      activePaths.promptsDir,
      activePaths.runsDir,
    ]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    fs.rmSync(activePaths.eventsFile, { force: true });
    fs.rmSync(activePaths.indexFile, { force: true });
    return initializeLegacyState(activePaths, legacyWriteLease);
  });
}
