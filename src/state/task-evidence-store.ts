import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { ZigrixPaths } from './paths.js';
import { TaskContractError, type EvidencePending, type SubmissionRecord, type TaskMetadataV2 } from './task-model.js';
import { canonicalTaskId } from './task-store.js';

export type EvidenceArtifact = { schemaVersion: 1; taskId: string; unitId: string; submissionId: string; assignmentEpoch: number; payload: unknown };
export type StagedEvidence = EvidencePending & { created: boolean };
const MAX_PATH_COMPONENT_BYTES = 255;
const MAX_EVIDENCE_PATH_BYTES = 1023;

export function encodeEvidence(artifact: EvidenceArtifact): Buffer {
  validateArtifact(artifact);
  return Buffer.from(`${canonicalEvidenceJson(artifact)}\n`, 'utf8');
}

function safeSegment(value: string, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) || value === '.' || value === '..' ||
      Buffer.byteLength(value, 'utf8') > MAX_PATH_COMPONENT_BYTES) {
    throw new TaskContractError('evidence_conflict', `Invalid evidence ${field}`);
  }
  return value;
}

function containedPath(rootPath: string, candidatePath: string, field: string): string {
  const root = path.resolve(rootPath); const candidate = path.resolve(candidatePath); const relative = path.relative(root, candidate);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new TaskContractError('evidence_conflict', `${field} escapes evidence root`);
  }
  return candidate;
}

function validatePathBounds(candidate: string, field: string): void {
  if (Buffer.byteLength(candidate, 'utf8') > MAX_EVIDENCE_PATH_BYTES ||
      candidate.split(path.sep).some((segment) => Buffer.byteLength(segment, 'utf8') > MAX_PATH_COMPONENT_BYTES)) {
    throw new TaskContractError('evidence_conflict', `${field} exceeds filesystem path limits`);
  }
}

function makeDirectoryDurable(directory: string): void {
  const missing: string[] = [];
  let current = directory;
  while (!fs.existsSync(current)) {
    missing.push(current);
    const parent = path.dirname(current);
    if (parent === current) throw new TaskContractError('evidence_conflict', `Cannot create evidence directory ${directory}`);
    current = parent;
  }
  const ancestor = fs.statSync(current);
  if (!ancestor.isDirectory()) throw new TaskContractError('evidence_conflict', 'Evidence directory parent is not a directory');
  if (missing.length === 0) {
    fsyncDirectory(directory);
    fsyncDirectory(path.dirname(directory));
    return;
  }
  for (const target of missing.reverse()) {
    fs.mkdirSync(target);
    const stat = fs.lstatSync(target);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TaskContractError('evidence_conflict', 'Evidence directory contains a symbolic-link boundary');
    fsyncDirectory(target);
    fsyncDirectory(path.dirname(target));
  }
}

function createContainedDirectory(rootPath: string, directory: string): void {
  const root = path.resolve(rootPath); const target = containedPath(root, directory, 'Evidence directory');
  validatePathBounds(target, 'Evidence directory');
  makeDirectoryDurable(root);
  if (fs.lstatSync(root).isSymbolicLink()) throw new TaskContractError('evidence_conflict', 'Evidence root must not be a symbolic link');
  let current = root;
  for (const segment of path.relative(root, target).split(path.sep)) {
    current = path.join(current, segment);
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TaskContractError('evidence_conflict', 'Evidence directory contains a symbolic-link boundary');
      fsyncDirectory(current);
      fsyncDirectory(path.dirname(current));
    } else {
      makeDirectoryDurable(current);
    }
  }
}

function validatePendingPaths(paths: ZigrixPaths, pending: EvidencePending): void {
  const tempPath = containedPath(paths.evidenceDir, pending.tempPath, 'Pending temp path');
  const finalPath = containedPath(paths.evidenceDir, pending.finalPath, 'Pending final path');
  validatePathBounds(tempPath, 'Pending temp path');
  validatePathBounds(finalPath, 'Pending final path');
  if (!path.isAbsolute(pending.tempPath) || tempPath !== pending.tempPath || !path.isAbsolute(pending.finalPath) || finalPath !== pending.finalPath) {
    throw new TaskContractError('evidence_conflict', 'Pending evidence paths must be canonical absolute paths');
  }
}

export function evidencePaths(paths: ZigrixPaths, taskId: string, unitId: string, commandId: string, submissionId: string): { tempPath: string; finalPath: string } {
  const root = path.resolve(paths.evidenceDir); const unitRoot = path.join(root, safeSegment(canonicalTaskId(taskId), 'taskId'), safeSegment(unitId, 'unitId'));
  const tempPath = containedPath(root, path.join(unitRoot, '.tmp', `${safeSegment(commandId, 'commandId')}.tmp`), 'Evidence temp path');
  const finalPath = containedPath(root, path.join(unitRoot, `${safeSegment(submissionId, 'submissionId')}.json`), 'Evidence final path');
  validatePathBounds(tempPath, 'Evidence temp path'); validatePathBounds(finalPath, 'Evidence final path');
  return { tempPath, finalPath };
}

function digest(bytes: Buffer): string { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function fsyncDirectory(directory: string): void { const fd = fs.openSync(directory, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function verifyFile(rootPath: string, file: string, expectedDigest: string, expectedLength: number): Buffer {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new TaskContractError('evidence_conflict', `Evidence is not a regular owned file: ${file}`);
  containedPath(fs.realpathSync(rootPath), fs.realpathSync(file), 'Evidence real path');
  const bytes = fs.readFileSync(file);
  if (bytes.length !== expectedLength || digest(bytes) !== expectedDigest) throw new TaskContractError('evidence_conflict', `Evidence verification failed: ${file}`);
  return bytes;
}

function makeFileDurable(file: string): void {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fsyncDirectory(path.dirname(file));
}

export function stageEvidence(paths: ZigrixPaths, commandId: string, artifact: EvidenceArtifact): StagedEvidence {
  const bytes = encodeEvidence(artifact); const artifactDigest = digest(bytes);
  const locations = evidencePaths(paths, artifact.taskId, artifact.unitId, commandId, artifact.submissionId);
  createContainedDirectory(paths.evidenceDir, path.dirname(locations.tempPath));
  containedPath(fs.realpathSync(paths.evidenceDir), fs.realpathSync(path.dirname(locations.tempPath)), 'Evidence staging directory');
  let created = false;
  try {
    const fd = fs.openSync(locations.tempPath, 'wx', 0o600); created = true;
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDirectory(path.dirname(locations.tempPath));
    return { ...locations, submissionId: artifact.submissionId, digest: artifactDigest, byteLength: bytes.length, created: true };
  } catch (error) {
    if (created) {
      try {
        fs.rmSync(locations.tempPath, { force: true });
        fsyncDirectory(path.dirname(locations.tempPath));
      } catch (cleanupError) {
        throw new TaskContractError('evidence_conflict', `Partial evidence cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      throw error;
    }
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    verifyFile(paths.evidenceDir, locations.tempPath, artifactDigest, bytes.length);
    makeFileDurable(locations.tempPath);
    verifyFile(paths.evidenceDir, locations.tempPath, artifactDigest, bytes.length);
    return { ...locations, submissionId: artifact.submissionId, digest: artifactDigest, byteLength: bytes.length, created: false };
  }
}

export function finalizeEvidence(paths: ZigrixPaths, pending: EvidencePending): void {
  validatePendingPaths(paths, pending);
  if (fs.existsSync(pending.finalPath)) {
    verifyFile(paths.evidenceDir, pending.finalPath, pending.digest, pending.byteLength);
    makeFileDurable(pending.finalPath);
    verifyFile(paths.evidenceDir, pending.finalPath, pending.digest, pending.byteLength);
    if (fs.existsSync(pending.tempPath)) {
      verifyFile(paths.evidenceDir, pending.tempPath, pending.digest, pending.byteLength);
      fs.rmSync(pending.tempPath);
      fsyncDirectory(path.dirname(pending.tempPath));
    }
    return;
  }
  if (!fs.existsSync(pending.tempPath)) throw new TaskContractError('evidence_conflict', 'Pending evidence temp is missing');
  verifyFile(paths.evidenceDir, pending.tempPath, pending.digest, pending.byteLength);
  createContainedDirectory(paths.evidenceDir, path.dirname(pending.finalPath));
  try { fs.linkSync(pending.tempPath, pending.finalPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    verifyFile(paths.evidenceDir, pending.finalPath, pending.digest, pending.byteLength);
  }
  makeFileDurable(pending.finalPath);
  verifyFile(paths.evidenceDir, pending.finalPath, pending.digest, pending.byteLength);
  fs.rmSync(pending.tempPath);
  fsyncDirectory(path.dirname(pending.tempPath));
}

export function cleanupStagedEvidence(paths: ZigrixPaths, staged: StagedEvidence): 'removed' | 'not_created' | 'missing' {
  validatePendingPaths(paths, staged);
  if (!staged.created) return 'not_created';
  if (!fs.existsSync(staged.tempPath)) return 'missing';
  verifyFile(paths.evidenceDir, staged.tempPath, staged.digest, staged.byteLength); fs.rmSync(staged.tempPath); fsyncDirectory(path.dirname(staged.tempPath)); return 'removed';
}

function validateJsonValue(raw: unknown, location: string, ancestors = new WeakSet<object>()): void {
  if (raw === null || typeof raw === 'string' || typeof raw === 'boolean') return;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) throw new TaskContractError('evidence_conflict', `Evidence ${location} is not a canonical JSON number`);
    return;
  }
  if (typeof raw !== 'object') throw new TaskContractError('evidence_conflict', `Evidence ${location} is not a JSON value`);
  if (ancestors.has(raw)) throw new TaskContractError('evidence_conflict', `Evidence ${location} is circular`);
  ancestors.add(raw);
  if (Object.getOwnPropertySymbols(raw).length > 0) throw new TaskContractError('evidence_conflict', `Evidence ${location} has symbol properties`);
  if (Array.isArray(raw)) {
    if (Object.getPrototypeOf(raw) !== Array.prototype) throw new TaskContractError('evidence_conflict', `Evidence ${location} is not a plain JSON array`);
    const names = Object.getOwnPropertyNames(raw).filter((name) => name !== 'length');
    if (names.length !== raw.length) throw new TaskContractError('evidence_conflict', `Evidence ${location} is a sparse or extended array`);
    for (let index = 0; index < raw.length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!descriptor?.enumerable || !('value' in descriptor)) throw new TaskContractError('evidence_conflict', `Evidence ${location}[${index}] is not a JSON element`);
      validateJsonValue(descriptor.value, `${location}[${index}]`, ancestors);
    }
    ancestors.delete(raw);
    return;
  }
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw new TaskContractError('evidence_conflict', `Evidence ${location} is not a plain JSON object`);
  for (const key of Object.getOwnPropertyNames(raw)) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor?.enumerable || !('value' in descriptor)) throw new TaskContractError('evidence_conflict', `Evidence ${location}.${key} is not a JSON property`);
    validateJsonValue(descriptor.value, `${location}.${key}`, ancestors);
  }
  ancestors.delete(raw);
}

function canonicalizeEvidence(raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map(canonicalizeEvidence);
  if (raw && typeof raw === 'object') {
    const value = raw as Record<string, unknown>;
    return Object.fromEntries(Object.keys(value).sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
      .map((key) => [key, canonicalizeEvidence(value[key])]));
  }
  return raw;
}

function canonicalEvidenceJson(raw: unknown): string {
  validateJsonValue(raw, 'artifact');
  return JSON.stringify(canonicalizeEvidence(raw));
}

function validateArtifact(raw: unknown): EvidenceArtifact {
  validateJsonValue(raw, 'artifact');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TaskContractError('evidence_conflict', 'Evidence artifact is not an object');
  const value = raw as Record<string, unknown>;
  const allowed = ['schemaVersion', 'taskId', 'unitId', 'submissionId', 'assignmentEpoch', 'payload'];
  if (Object.keys(value).length !== allowed.length || Object.keys(value).some((key) => !allowed.includes(key)) ||
      !Object.prototype.hasOwnProperty.call(value, 'payload') || value.schemaVersion !== 1 || typeof value.taskId !== 'string' ||
      typeof value.unitId !== 'string' || typeof value.submissionId !== 'string' ||
      !Number.isSafeInteger(value.assignmentEpoch) || Number(value.assignmentEpoch) < 1) {
    throw new TaskContractError('evidence_conflict', 'Evidence artifact has an invalid closed envelope');
  }
  canonicalTaskId(value.taskId); safeSegment(value.unitId, 'unitId'); safeSegment(value.submissionId, 'submissionId');
  return value as unknown as EvidenceArtifact;
}

export function readAcceptedEvidence(paths: ZigrixPaths, snapshot: TaskMetadataV2): Array<{ unitId: string; submission: SubmissionRecord; artifact: EvidenceArtifact }> {
  return snapshot.units.map((unit) => {
    const submission = unit.submissions.find((item) => item.id === unit.acceptedSubmissionId);
    if (!submission || submission.decision?.kind !== 'APPROVED') throw new TaskContractError('evidence_conflict', `Unit ${unit.id} has no accepted evidence`);
    const expected = containedPath(paths.evidenceDir, path.resolve(paths.evidenceDir, submission.artifactPath), 'Accepted evidence');
    validatePathBounds(expected, 'Accepted evidence');
    const bytes = verifyFile(paths.evidenceDir, expected, submission.digest, submission.byteLength);
    let artifact: EvidenceArtifact;
    try { artifact = validateArtifact(JSON.parse(bytes.toString('utf8'))); }
    catch (error) {
      if (error instanceof TaskContractError) throw error;
      throw new TaskContractError('evidence_conflict', `Accepted evidence is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!bytes.equals(encodeEvidence(artifact))) throw new TaskContractError('evidence_conflict', 'Accepted evidence is not canonically encoded');
    if (artifact.taskId !== snapshot.taskId || artifact.unitId !== unit.id || artifact.submissionId !== submission.id ||
        artifact.assignmentEpoch !== submission.assignmentEpoch) throw new TaskContractError('evidence_conflict', 'Accepted evidence identity mismatch');
    return { unitId: unit.id, submission, artifact };
  });
}
