import fs from 'node:fs';
import path from 'node:path';

import {
  readAuthorityMarker,
  withLegacyWriteAuthority,
  withLegacyWriteLease,
  type AuthorityPaths,
  type LegacyWriteLease,
} from './authority.js';
import type {
  AppendCanonicalEventRequest,
  EventSequencer,
  SequencedEvent,
} from './event-sequencer.js';

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Normalize a legacy event to the standard envelope.
 * - `timestamp` → `ts`
 * - top-level `agentId`/`reason` → payload
 */
function normalizeEvent(raw: Record<string, unknown>, location: string): Record<string, unknown> {
  const event = { ...raw };

  // timestamp → ts
  if ('timestamp' in event && !('ts' in event)) {
    event.ts = event.timestamp;
    delete event.timestamp;
  }

  // Synthesize payload only at the truly absent legacy boundary.
  if (!Object.prototype.hasOwnProperty.call(event, 'payload')) {
    event.payload = {};
  } else if (event.payload === null || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    throw new Error(`${location}: event payload must be an object when present`);
  }
  const payload = event.payload as Record<string, unknown>;

  // Move top-level agentId/reason into payload if not already there
  if ('agentId' in event && event.agentId !== undefined && !('agentId' in payload)) {
    payload.agentId = event.agentId;
  }
  if ('reason' in event && event.reason !== undefined && !('reason' in payload)) {
    payload.reason = event.reason;
  }

  return event;
}
function assertLegacyEventBoundary(eventsFile: string, event: Record<string, unknown>): void {
  if (
    path.extname(path.resolve(eventsFile)) !== '.jsonl'
    || 'eventId' in event
    || event.kind === 'event'
    || event.kind === 'event_hole'
  ) {
    throw new Error('legacy events require a JSONL target; canonical events must be appended through appendCanonicalEvent');
  }
}

const TASK_ID_RE = /^(DEV|TEST|TASK)-\d{8}-\d{3}$/;

function assertLegacyEventTaskId(event: Record<string, unknown>): void {
  if ('taskId' in event && (typeof event.taskId !== 'string' || !TASK_ID_RE.test(event.taskId))) {
    throw new Error('legacy event taskId must match DEV|TEST|TASK-YYYYMMDD-NNN');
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

function assertRawPathHasNoSymlinkTraversal(value: string): void {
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
        throw new Error(`legacy event path contains a symlink component before canonicalization: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
}

function assertRealDirectoryComponents(directory: string): void {
  const resolved = path.resolve(directory);
  const root = path.parse(resolved).root;
  let current = root;
  for (const component of resolved.slice(root.length).split(path.sep)) {
    if (!component) continue;
    current = path.join(current, component);
    let metadata: fs.Stats;
    try {
      metadata = fs.lstatSync(current);
    } catch (error) {
      throw new Error(
        `legacy event parent validation failed for ${current}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (metadata.isSymbolicLink()
      ? !isDarwinSystemRootAlias(current, root)
      : !metadata.isDirectory()) {
      throw new Error(`legacy event parent must contain only real directories: ${current}`);
    }
  }
}

function pathEntryExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function jsonRoundTripRecord(value: Record<string, unknown>, location: string): Record<string, unknown> {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(
      `${location}: event must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (serialized === undefined) {
    throw new Error(`${location}: event must serialize to an object`);
  }
  const parsed = JSON.parse(serialized) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${location}: event must serialize to an object`);
  }
  return parsed as Record<string, unknown>;
}

function isRealDirectory(directory: string): boolean {
  try {
    const metadata = fs.lstatSync(directory);
    return !metadata.isSymbolicLink() && metadata.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function hasZigrixAuthorityLayout(root: string): boolean {
  return [
    'locks',
    'quarantine',
    'event-sequencer',
    'journals',
    'snapshots',
  ].every((directory) => isRealDirectory(path.join(root, directory)));
}

function rejectNestedCanonicalAuthority(eventsFile: string): void {
  const eventRoot = path.dirname(eventsFile);
  let ancestor = path.dirname(eventRoot);
  while (ancestor !== path.dirname(ancestor)) {
    const authorityPaths: AuthorityPaths = {
      authorityMarkerFile: path.join(ancestor, 'authority.json'),
      quarantineDir: path.join(ancestor, 'quarantine'),
      locksDir: path.join(ancestor, 'locks'),
    };
    const markerExists = pathEntryExists(authorityPaths.authorityMarkerFile)
      || pathEntryExists(`${authorityPaths.authorityMarkerFile}.witness`);
    if (markerExists) {
      const state = readAuthorityMarker(authorityPaths);
      if (state.state === 'canonical' || state.state === 'corrupt_canonical') {
        throw new Error(`legacy event target is nested beneath ${state.state} authority root: ${ancestor}`);
      }
    }
    ancestor = path.dirname(ancestor);
  }
}

function authorityPathsForRoot(root: string): AuthorityPaths {
  return {
    authorityMarkerFile: path.join(root, 'authority.json'),
    quarantineDir: path.join(root, 'quarantine'),
    locksDir: path.join(root, 'locks'),
  };
}

function discoverControllingAncestorAuthorities(eventsFile: string): AuthorityPaths[] {
  const eventRoot = path.dirname(eventsFile);
  const roots: string[] = [];
  let ancestor = path.dirname(eventRoot);
  while (ancestor !== path.dirname(ancestor)) {
    const authority = authorityPathsForRoot(ancestor);
    const hasAuthorityEvidence = pathEntryExists(authority.authorityMarkerFile)
      || pathEntryExists(`${authority.authorityMarkerFile}.witness`);
    if (hasAuthorityEvidence || hasZigrixAuthorityLayout(ancestor)) roots.push(ancestor);
    ancestor = path.dirname(ancestor);
  }
  return roots
    .sort((left, right) => left.split(path.sep).length - right.split(path.sep).length)
    .map(authorityPathsForRoot);
}

function caseFoldPath(value: string): string {
  return path.resolve(value).normalize('NFC').toLowerCase();
}

function sameAuthorityRoot(left: AuthorityPaths, right: AuthorityPaths): boolean {
  return caseFoldPath(left.authorityMarkerFile) === caseFoldPath(right.authorityMarkerFile)
    && caseFoldPath(left.locksDir) === caseFoldPath(right.locksDir)
    && caseFoldPath(left.quarantineDir) === caseFoldPath(right.quarantineDir);
}

function withControllingLegacyAuthorities<T>(
  eventsFile: string,
  suppliedLease: LegacyWriteLease | undefined,
  action: (exactLease: LegacyWriteLease) => T,
): T {
  const exactAuthority = legacyEventAuthorityPaths(eventsFile);
  const ancestors = discoverControllingAncestorAuthorities(eventsFile)
    .filter((candidate) => !sameAuthorityRoot(candidate, exactAuthority));

  const acquire = (index: number): T => {
    if (index < ancestors.length) {
      return withLegacyWriteAuthority(ancestors[index], () => acquire(index + 1));
    }
    return withLegacyWriteLease(exactAuthority, suppliedLease, (exactLease) => {
      const observed = discoverControllingAncestorAuthorities(eventsFile)
        .filter((candidate) => !sameAuthorityRoot(candidate, exactAuthority));
      if (
        observed.length !== ancestors.length
        || observed.some((candidate, candidateIndex) =>
          !sameAuthorityRoot(candidate, ancestors[candidateIndex]))
      ) {
        throw new Error('controlling authority roots changed during legacy event append');
      }
      return action(exactLease);
    });
  };

  return acquire(0);
}

function canonicalLegacyEventFile(eventsFile: string): string {
  assertRawPathHasNoSymlinkTraversal(eventsFile);
  const canonical = path.resolve(eventsFile);
  if (path.extname(canonical) !== '.jsonl') {
    throw new Error('legacy events target must be a JSONL file');
  }
  if (
    path.basename(path.dirname(canonical)).toLowerCase() === 'event-sequencer'
    && path.basename(canonical).toLowerCase() === 'events.jsonl'
  ) {
    throw new Error('canonical events must be appended through appendCanonicalEvent');
  }
  return canonical;
}

function assertLegacyEventTarget(eventsFile: string): void {
  if (path.extname(eventsFile) !== '.jsonl') {
    throw new Error('legacy events target must be a JSONL file');
  }
  const parent = path.dirname(eventsFile);
  assertRealDirectoryComponents(parent);
  try {
    const metadata = fs.lstatSync(eventsFile);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`legacy events target must be a regular file: ${eventsFile}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function assertLegacyEventPayload(event: Record<string, unknown>, location: string): void {
  if (
    Object.prototype.hasOwnProperty.call(event, 'payload')
    && (event.payload === null || typeof event.payload !== 'object' || Array.isArray(event.payload))
  ) {
    throw new Error(`${location}: event payload must be an object when present`);
  }
}

function legacyEventAuthorityPaths(eventsFile: string): AuthorityPaths {
  const baseDir = path.dirname(path.resolve(eventsFile));
  return {
    authorityMarkerFile: path.join(baseDir, 'authority.json'),
    quarantineDir: path.join(baseDir, 'quarantine'),
    locksDir: path.join(baseDir, 'locks'),
  };
}

/** Explicit versioned boundary for the retained legacy JSONL store. */
export function appendLegacyEventV1(
  eventsFile: string,
  event: Record<string, unknown>,
  legacyWriteLease?: LegacyWriteLease,
): Record<string, unknown> {
  assertLegacyEventBoundary(eventsFile, event);
  const canonicalEventsFile = canonicalLegacyEventFile(eventsFile);
  const stableEvent = jsonRoundTripRecord(event, `${canonicalEventsFile}:append`);
  assertLegacyEventBoundary(canonicalEventsFile, stableEvent);
  assertLegacyEventPayload(stableEvent, `${canonicalEventsFile}:append`);
  assertLegacyEventTaskId(stableEvent);
  return withControllingLegacyAuthorities(canonicalEventsFile, legacyWriteLease, () => {
    assertLegacyEventTarget(canonicalEventsFile);
    rejectNestedCanonicalAuthority(canonicalEventsFile);
    const payload = { ...stableEvent, ts: stableEvent.ts ?? nowIso() };
    const parent = path.dirname(canonicalEventsFile);
    let existed = true;
    try {
      fs.lstatSync(canonicalEventsFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      existed = false;
    }
    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const descriptor = fs.openSync(
      canonicalEventsFile,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | noFollow,
      0o600,
    );
    try {
      const metadata = fs.fstatSync(descriptor);
      if (!metadata.isFile() || metadata.nlink !== 1) {
        throw new Error('legacy events store must be an isolated regular file');
      }
      try {
        fs.writeFileSync(descriptor, `${JSON.stringify(payload)}\n`, 'utf8');
        fs.fsyncSync(descriptor);
      } catch (writeError) {
        try {
          fs.ftruncateSync(descriptor, metadata.size);
          fs.fsyncSync(descriptor);
        } catch (rollbackError) {
          throw new Error(
            `legacy event append failed and rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
            { cause: writeError },
          );
        }
        throw writeError;
      }
    } finally {
      fs.closeSync(descriptor);
    }
    if (!existed) {
      const parentDescriptor = fs.openSync(
        parent,
        fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | noFollow,
      );
      try {
        fs.fsyncSync(parentDescriptor);
      } finally {
        fs.closeSync(parentDescriptor);
      }
    }
    return payload;
  });
}

/** Backward-compatible alias; canonical records and destinations are rejected. */
export function appendEvent(
  eventsFile: string,
  event: Record<string, unknown>,
  legacyWriteLease?: LegacyWriteLease,
): Record<string, unknown> {
  return appendLegacyEventV1(eventsFile, event, legacyWriteLease);
}

/** Explicit entry point for the durable global EventSequencer. */
export function appendCanonicalEvent(
  sequencer: EventSequencer,
  request: AppendCanonicalEventRequest,
): SequencedEvent {
  return sequencer.append(request);
}

export function loadEvents(eventsFile: string): Array<Record<string, unknown>> {
  const canonicalEventsFile = canonicalLegacyEventFile(eventsFile);
  const parent = path.dirname(canonicalEventsFile);
  assertRealDirectoryComponents(parent);

  let metadata: fs.Stats;
  try {
    metadata = fs.lstatSync(canonicalEventsFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`event store must be a regular non-symlink file: ${canonicalEventsFile}`);
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const descriptor = fs.openSync(canonicalEventsFile, fs.constants.O_RDONLY | noFollow);
  let contents: string;
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== metadata.dev || opened.ino !== metadata.ino) {
      throw new Error(`event store changed during open: ${canonicalEventsFile}`);
    }
    contents = fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
  const observed = fs.lstatSync(canonicalEventsFile);
  if (
    observed.isSymbolicLink()
    || !observed.isFile()
    || observed.dev !== metadata.dev
    || observed.ino !== metadata.ino
  ) {
    throw new Error(`event store changed during read: ${canonicalEventsFile}`);
  }
  eventsFile = canonicalEventsFile;
  const events: Array<Record<string, unknown>> = [];
  for (const [index, line] of contents.split(/\r?\n/).entries()) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch (error) {
      throw new Error(
        `${eventsFile}:${index + 1}: invalid event JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${eventsFile}:${index + 1}: event record must be an object`);
    }
    events.push(normalizeEvent(parsed as Record<string, unknown>, `${eventsFile}:${index + 1}`));
  }
  return events;
}
