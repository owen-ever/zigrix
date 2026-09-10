import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import type { ZigrixConfig } from '../config/schema.js';

export type ZigrixPaths = {
  baseDir: string;
  tasksDir: string;
  promptsDir: string;
  evidenceDir: string;
  eventsFile: string;
  indexFile: string;
  runsDir: string;
  rulesDir: string;
  goalsDir: string;
  dispatchAttemptsDir: string;
  /** Alias retained for callers that use the shorter canonical entity name. */
  attemptsDir: string;
  repositoriesDir: string;
  worktreesDir: string;
  ingressDir: string;
  ingressInboxDir: string;
  ingressStateFile: string;
  ingressLockFile: string;
  eventSequencerDir: string;
  eventSequencerStateFile: string;
  eventSequencerLogFile: string;
  eventSequencerLockFile: string;
  journalsDir: string;
  locksDir: string;
  goalLocksDir: string;
  authorityMarkerFile: string;
  quarantineDir: string;
  snapshotsDir: string;
};

export function resolvePaths(config: ZigrixConfig): ZigrixPaths {
  const baseDir = config.paths.baseDir;
  const dispatchAttemptsDir = path.join(baseDir, 'dispatch-attempts');
  const ingressDir = path.join(baseDir, 'ingress');
  const eventSequencerDir = path.join(baseDir, 'event-sequencer');
  const locksDir = path.join(baseDir, 'locks');

  return {
    baseDir,
    tasksDir: config.paths.tasksDir,
    promptsDir: config.paths.promptsDir,
    evidenceDir: config.paths.evidenceDir,
    eventsFile: config.paths.eventsFile,
    indexFile: config.paths.indexFile,
    runsDir: config.paths.runsDir,
    rulesDir: config.paths.rulesDir,
    goalsDir: path.join(baseDir, 'goals'),
    dispatchAttemptsDir,
    attemptsDir: dispatchAttemptsDir,
    repositoriesDir: path.join(baseDir, 'repositories'),
    worktreesDir: path.join(baseDir, 'worktrees'),
    ingressDir,
    ingressInboxDir: path.join(ingressDir, 'inbox'),
    ingressStateFile: path.join(ingressDir, 'state.json'),
    ingressLockFile: path.join(locksDir, 'ingress.lock'),
    eventSequencerDir,
    eventSequencerStateFile: path.join(eventSequencerDir, 'state.json'),
    eventSequencerLogFile: path.join(eventSequencerDir, 'events.jsonl'),
    eventSequencerLockFile: path.join(locksDir, 'event-sequencer.lock'),
    journalsDir: path.join(baseDir, 'journals'),
    locksDir,
    goalLocksDir: path.join(locksDir, 'goals'),
    authorityMarkerFile: path.join(baseDir, 'authority.json'),
    quarantineDir: path.join(baseDir, 'quarantine'),
    snapshotsDir: path.join(baseDir, 'snapshots'),
  };
}

export function ensureBaseState(paths: ZigrixPaths): void {
  for (const directory of [
    paths.baseDir,
    paths.tasksDir,
    paths.promptsDir,
    paths.evidenceDir,
    paths.runsDir,
    paths.rulesDir,
    paths.goalsDir,
    paths.dispatchAttemptsDir,
    paths.repositoriesDir,
    paths.worktreesDir,
    paths.ingressDir,
    paths.ingressInboxDir,
    paths.eventSequencerDir,
    paths.journalsDir,
    paths.locksDir,
    paths.goalLocksDir,
    paths.quarantineDir,
    paths.snapshotsDir,
  ]) {
    fs.mkdirSync(directory, { recursive: true });
  }
}

function encodePathIdentifier(value: string, name: string): string {
  if (value.length === 0 || value === '.' || value === '..' || value.includes('\0')) {
    throw new Error(`${name} must be a non-empty path-safe identifier`);
  }
  const digest = createHash('sha256').update(value, 'utf8').digest('hex');
  return `v1-${digest}`;
}

function expectGeneration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('dispatchGeneration must be a positive safe integer');
  }
  return value;
}

function expectDecimalSequence(value: string, name: string): string {
  if (!/^(0|[1-9]\d*)$/.test(value) || BigInt(value) > 18_446_744_073_709_551_615n) {
    throw new Error(`${name} must be a canonical uint64 decimal string`);
  }
  return value;
}

export function resolveGoalPath(paths: ZigrixPaths, goalId: string): string {
  return path.join(paths.goalsDir, `${encodePathIdentifier(goalId, 'goalId')}.json`);
}

export function resolveDispatchAttemptPath(
  paths: ZigrixPaths,
  dispatchId: string,
  dispatchGeneration: number,
): string {
  return path.join(
    paths.dispatchAttemptsDir,
    `${encodePathIdentifier(dispatchId, 'dispatchId')}.${expectGeneration(dispatchGeneration)}.json`,
  );
}

export function resolveRepositoryPath(paths: ZigrixPaths, repositoryId: string): string {
  return path.join(paths.repositoriesDir, `${encodePathIdentifier(repositoryId, 'repositoryId')}.json`);
}

export function resolveWorktreePath(paths: ZigrixPaths, worktreeId: string): string {
  return path.join(paths.worktreesDir, `${encodePathIdentifier(worktreeId, 'worktreeId')}.json`);
}

export function resolveIngressEntryPath(paths: ZigrixPaths, ingressSeq: string): string {
  return path.join(paths.ingressInboxDir, `${expectDecimalSequence(ingressSeq, 'ingressSeq')}.json`);
}

export function resolveGoalJournalDir(paths: ZigrixPaths, goalId: string): string {
  return path.join(paths.journalsDir, encodePathIdentifier(goalId, 'goalId'));
}

export function resolveGoalJournalPath(paths: ZigrixPaths, goalId: string, operationId: string): string {
  return path.join(
    resolveGoalJournalDir(paths, goalId),
    `${encodePathIdentifier(operationId, 'operationId')}.json`,
  );
}

export function resolveGoalLockPath(paths: ZigrixPaths, goalId: string): string {
  return path.join(paths.goalLocksDir, `${encodePathIdentifier(goalId, 'goalId')}.lock`);
}

export function resolveQuarantinePath(paths: ZigrixPaths, recordId: string): string {
  return path.join(paths.quarantineDir, `${encodePathIdentifier(recordId, 'recordId')}.json`);
}

export function resolveSnapshotPath(paths: ZigrixPaths, eventId: string): string {
  return path.join(paths.snapshotsDir, `${expectDecimalSequence(eventId, 'eventId')}.json`);
}
export function resolveIngressStatePath(paths: ZigrixPaths): string {
  return paths.ingressStateFile;
}

export function resolveIngressLockPath(paths: ZigrixPaths): string {
  return paths.ingressLockFile;
}

export function resolveEventSequencerStatePath(paths: ZigrixPaths): string {
  return paths.eventSequencerStateFile;
}

export function resolveEventSequencerLogPath(paths: ZigrixPaths): string {
  return paths.eventSequencerLogFile;
}

export function resolveEventSequencerLockPath(paths: ZigrixPaths): string {
  return paths.eventSequencerLockFile;
}

export function resolveAuthorityMarkerPath(paths: ZigrixPaths): string {
  return paths.authorityMarkerFile;
}

/** @deprecated Use ensureBaseState */
export const ensureProjectState = ensureBaseState;
