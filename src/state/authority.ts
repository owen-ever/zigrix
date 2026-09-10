import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import type { ZigrixPaths } from './paths.js';

export type AuthorityPaths = Pick<ZigrixPaths, 'authorityMarkerFile' | 'quarantineDir' | 'locksDir'>;

export const AUTHORITY_MARKER_SCHEMA_VERSION = 1 as const;
export const AUTHORITY_WITNESS_SCHEMA_VERSION = 1 as const;
let authorityMutationFaultTarget: string | null = null;
let authorityMutationBeforeSpawn: ((context: { parent: string; target: string }) => void) | null = null;

let authorityLockPublicationFault = false;
/** @internal Deterministic fault injection for anchored authority mutation tests. */
export function setAuthorityMutationTestHooks(hooks: {
  failTarget?: string;
  failLockBeforePublication?: boolean;
  beforeSpawn?: (context: { parent: string; target: string }) => void;
} | null): void {
  authorityMutationFaultTarget = hooks?.failTarget ?? null;
  authorityLockPublicationFault = hooks?.failLockBeforePublication ?? false;
  authorityMutationBeforeSpawn = hooks?.beforeSpawn ?? null;
}

type AuthorityMarkerBase = {
  schemaVersion: typeof AUTHORITY_MARKER_SCHEMA_VERSION;
  kind: 'authority_marker';
  authorityGeneration: number;
  epoch: string;
  sourceGeneration: string;
  committedGeneration: string;
  manifestPath: string;
  manifestHash: string;
  cutoverAt: string;
};

export type CanonicalAuthorityMarker = AuthorityMarkerBase & {
  authority: 'goal-v1';
  businessMutationGeneration: number;
  rolledBackAt: null;
};

export type RolledBackAuthorityMarker = AuthorityMarkerBase & {
  authority: 'legacy';
  businessMutationGeneration: 0;
  rolledBackAt: string;
};

export type AuthorityMarker = CanonicalAuthorityMarker | RolledBackAuthorityMarker;

type AuthorityWitness = {
  schemaVersion: typeof AUTHORITY_WITNESS_SCHEMA_VERSION;
  kind: 'authority_witness';
  canonicalAuthorityEstablished: true;
  markerIdentity: string;
  markerHash: string;
  marker: AuthorityMarker;
};

export type AuthorityState =
  | { state: 'legacy'; marker: RolledBackAuthorityMarker | null }
  | { state: 'canonical'; marker: CanonicalAuthorityMarker }
  | {
    state: 'corrupt_canonical';
    marker: null;
    sourceHash: string;
    quarantinePath: string;
    error: string;
    interruptedMarker?: AuthorityMarker;
    interruptedPreviousMarker?: AuthorityMarker;
  };

export type LegacyWriteAuthorityErrorCode = 'legacy_write_rejected' | 'corrupt_canonical';

export class LegacyWriteAuthorityError extends Error {
  constructor(readonly code: LegacyWriteAuthorityErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'LegacyWriteAuthorityError';
  }
}

function validateAuthorityMarker(value: unknown): AuthorityMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('authority marker must be an object');
  }
  const marker = value as Record<string, unknown>;
  const keys = [
    'schemaVersion',
    'kind',
    'authority',
    'authorityGeneration',
    'epoch',
    'sourceGeneration',
    'committedGeneration',
    'manifestPath',
    'manifestHash',
    'businessMutationGeneration',
    'cutoverAt',
    'rolledBackAt',
  ];
  if (Object.keys(marker).length !== keys.length || keys.some((key) => !Object.hasOwn(marker, key))) {
    throw new Error('authority marker has missing or unknown fields');
  }
  if (marker.schemaVersion !== AUTHORITY_MARKER_SCHEMA_VERSION || marker.kind !== 'authority_marker') {
    throw new Error('unsupported authority marker schema');
  }
  if (marker.authority !== 'legacy' && marker.authority !== 'goal-v1') {
    throw new Error('authority must be legacy or goal-v1');
  }
  if (!Number.isSafeInteger(marker.authorityGeneration) || (marker.authorityGeneration as number) < 1) {
    throw new Error('authorityGeneration must be a positive safe integer');
  }
  if (!Number.isSafeInteger(marker.businessMutationGeneration) || (marker.businessMutationGeneration as number) < 0) {
    throw new Error('businessMutationGeneration must be a non-negative safe integer');
  }
  for (const field of ['epoch', 'sourceGeneration', 'committedGeneration', 'manifestPath', 'manifestHash', 'cutoverAt'] as const) {
    if (typeof marker[field] !== 'string' || marker[field].length === 0) {
      throw new Error(`${field} must be a non-empty string`);
    }
  }
  for (const field of ['sourceGeneration', 'committedGeneration', 'manifestHash'] as const) {
    if (!/^[a-f0-9]{64}$/.test(marker[field] as string)) {
      throw new Error(`${field} must be a lowercase SHA-256 hash`);
    }
  }
  if (
    path.isAbsolute(marker.manifestPath as string)
    || (marker.manifestPath as string).split(/[\\/]/).some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('manifestPath must be a safe relative path');
  }
  if (!Number.isFinite(Date.parse(marker.cutoverAt as string))) {
    throw new Error('cutoverAt must be an ISO-compatible timestamp');
  }
  if (marker.authority === 'goal-v1') {
    if (marker.rolledBackAt !== null) throw new Error('canonical authority cannot be rolled back');
  } else {
    if ((marker.authorityGeneration as number) < 2) {
      throw new Error('rolled-back legacy authorityGeneration must include a canonical transition and rollback');
    }
    if (marker.businessMutationGeneration !== 0) {
      throw new Error('rolled-back legacy authority cannot record canonical business mutations');
    }
    if (typeof marker.rolledBackAt !== 'string' || !Number.isFinite(Date.parse(marker.rolledBackAt))) {
      throw new Error('rolled-back legacy authority requires rolledBackAt');
    }
    if (Date.parse(marker.rolledBackAt) < Date.parse(marker.cutoverAt as string)) {
      throw new Error('rolledBackAt cannot precede cutoverAt');
    }
  }
  return marker as AuthorityMarker;
}

function fsyncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}
function pathComponents(target: string, includeLeaf: boolean): string[] {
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

function assertNoSymlinkComponents(target: string, includeLeaf: boolean, label: string): void {
  const components = pathComponents(target, includeLeaf);
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index] as string;
    try {
      const entry = fs.lstatSync(component);
      if (entry.isSymbolicLink()) {
        if (index === 1) continue; // Trust only the platform's top-level namespace alias (for example macOS /var).
        throw new Error(`${label} contains unsupported symlink: ${component}`);
      }
      if (index < components.length - 1 && !entry.isDirectory()) {
        throw new Error(`${label} contains a non-directory component: ${component}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function durableEnsureDirectory(directory: string, label: string): void {
  const components = pathComponents(directory, true);
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index] as string;
    try {
      const entry = fs.lstatSync(component);
      if (entry.isSymbolicLink()) {
        if (index === 1) continue;
        throw new Error(`${label} must contain only real directories and no symlinks: ${component}`);
      }
      if (!entry.isDirectory()) {
        throw new Error(`${label} must contain only real directories and no symlinks: ${component}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(component);
      assertNoSymlinkComponents(parent, true, label);
      const result = runAnchoredDirectoryMutation(parent, path.basename(component), 'mkdir');
      if (result !== 'created') throw new Error(`${label} directory appeared concurrently: ${component}`);
    }
  }
}

function openVerifiedDirectory(directory: string, label: string): { descriptor: number; dev: number; ino: number } {
  assertNoSymlinkComponents(directory, true, label);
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
  assertNoSymlinkComponents(directory, true, label);
  const observed = fs.lstatSync(directory);
  if (observed.isSymbolicLink() || !observed.isDirectory() || observed.dev !== expected.dev || observed.ino !== expected.ino) {
    throw new Error(`${label} changed during mutation: ${directory}`);
  }
}


const ANCHORED_AUTHORITY_WRITE_HELPER = String.raw`
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const cwd = fs.statSync('.');
if (cwd.dev !== payload.dev || cwd.ino !== payload.ino) throw new Error('anchored cwd identity mismatch');
if (payload.target.includes('/') || payload.temporary.includes('/')) throw new Error('anchored write requires basename operands');
try {
  const existing = fs.lstatSync(payload.target);
  if (existing.isSymbolicLink() || !existing.isFile()) throw new Error('anchored authority target is not a regular file');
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
  if (payload.failBeforeRename) throw new Error('injected anchored authority rename failure');
  fs.renameSync(payload.temporary, payload.target);
  const cwdDescriptor = fs.openSync('.', fs.constants.O_RDONLY);
  try { fs.fsyncSync(cwdDescriptor); } finally { fs.closeSync(cwdDescriptor); }
} catch (error) {
  if (descriptor !== undefined) fs.closeSync(descriptor);
  try { fs.unlinkSync(payload.temporary); } catch (cleanup) { if (cleanup.code !== 'ENOENT') throw cleanup; }
  throw error;
}
`;

function runAnchoredAuthorityWrite(
  parent: string,
  verifiedParent: { dev: number; ino: number },
  target: string,
  temporary: string,
  contents: string,
): void {
  authorityMutationBeforeSpawn?.({ parent, target });
  const failBeforeRename = authorityMutationFaultTarget === target;
  if (failBeforeRename) authorityMutationFaultTarget = null;
  const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', ANCHORED_AUTHORITY_WRITE_HELPER], {
    cwd: parent,
    input: JSON.stringify({
      dev: verifiedParent.dev,
      ino: verifiedParent.ino,
      target,
      temporary,
      contents: Buffer.from(contents, 'utf8').toString('base64'),
      failBeforeRename,
    }),
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`anchored authority write failed: ${(result.stderr || result.stdout).trim()}`);
}
const ANCHORED_DIRECTORY_HELPER = String.raw`
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const cwd = fs.statSync('.');
if (cwd.dev !== payload.dev || cwd.ino !== payload.ino) throw new Error('anchored cwd identity mismatch');
if (payload.name.includes('/')) throw new Error('anchored directory mutation requires a basename');
const fsyncDirectory = (name) => {
  const descriptor = fs.openSync(name, fs.constants.O_RDONLY);
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
};
const processExists = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};
if (payload.operation === 'publishLock') {
  const prefix = '.' + payload.name + '.';
  for (const candidate of fs.readdirSync('.', { withFileTypes: true })) {
    if (!candidate.name.startsWith(prefix) || !candidate.name.endsWith('.tmp')) continue;
    const entry = fs.lstatSync(candidate.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('unsafe stale lock temp artifact');
    let stale = false;
    try {
      const owner = JSON.parse(fs.readFileSync(candidate.name + '/owner.json', 'utf8'));
      stale = Number.isSafeInteger(owner.builderPid) && !processExists(owner.builderPid);
    } catch (error) {
      stale = error.code === 'ENOENT' && Date.now() - entry.mtimeMs > 60000;
    }
    if (stale) fs.rmSync(candidate.name, { recursive: true });
  }
  const temporary = '.' + payload.name + '.' + process.pid + '.' + payload.nonce + '.tmp';
  fs.mkdirSync(temporary);
  const owner = {
    schemaVersion: 1,
    pid: payload.ownerPid,
    builderPid: process.pid,
    acquiredAt: payload.acquiredAt,
  };
  const ownerPath = temporary + '/owner.json';
  const descriptor = fs.openSync(ownerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    fs.writeFileSync(descriptor, JSON.stringify(owner, null, 2) + '\n');
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fsyncDirectory(temporary);
  if (payload.failBeforePublication) throw new Error('injected crash before lock publication');
  try {
    fs.renameSync(temporary, payload.name);
    fsyncDirectory('.');
    process.stdout.write('created');
  } catch (error) {
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    fs.rmSync(temporary, { recursive: true });
    const entry = fs.lstatSync(payload.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('anchored lock target is not a real directory');
    process.stdout.write('exists');
  }
} else if (payload.operation === 'mkdir') {
  try {
    fs.mkdirSync(payload.name);
    fsyncDirectory('.');
    process.stdout.write('created');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const entry = fs.lstatSync(payload.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('anchored lock target is not a real directory');
    process.stdout.write('exists');
  }
} else if (payload.operation === 'remove') {
  const entry = fs.lstatSync(payload.name);
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('anchored lock target is not a real directory');
  fs.rmSync(payload.name, { recursive: true });
  fsyncDirectory('.');
  process.stdout.write('removed');
} else {
  throw new Error('unsupported anchored directory operation');
}
`;

function runAnchoredDirectoryMutation(
  parent: string,
  name: string,
  operation: 'mkdir' | 'publishLock' | 'remove',
): 'created' | 'exists' | 'removed' {
  const verifiedParent = openVerifiedDirectory(parent, 'authority lock hierarchy');
  try {
    authorityMutationBeforeSpawn?.({ parent, target: name });
    const failBeforePublication = operation === 'publishLock' && authorityLockPublicationFault;
    if (failBeforePublication) authorityLockPublicationFault = false;
    const result = spawnSync(process.execPath, ['--input-type=commonjs', '-e', ANCHORED_DIRECTORY_HELPER], {
      cwd: parent,
      input: JSON.stringify({
        dev: verifiedParent.dev,
        ino: verifiedParent.ino,
        name,
        operation,
        ownerPid: process.pid,
        acquiredAt: new Date().toISOString(),
        nonce: randomUUID(),
        failBeforePublication,
      }),
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`anchored authority directory mutation failed: ${(result.stderr || result.stdout).trim()}`);
    return result.stdout.trim() as 'created' | 'exists' | 'removed';
  } finally {
    fs.closeSync(verifiedParent.descriptor);
  }
}

function writeFileAtomicDurable(filePath: string, contents: string): void {
  const parent = path.dirname(filePath);
  durableEnsureDirectory(parent, 'authority mutation hierarchy');
  assertNoSymlinkComponents(filePath, false, 'authority mutation hierarchy');
  const verifiedParent = openVerifiedDirectory(parent, 'authority mutation hierarchy');
  const target = path.basename(filePath);
  const temporary = `.${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    runAnchoredAuthorityWrite(parent, verifiedParent, target, temporary, contents);
    assertVerifiedDirectory(parent, verifiedParent, 'authority mutation hierarchy');
  } finally {
    fs.closeSync(verifiedParent.descriptor);
  }
}

export function authorityWitnessPath(paths: AuthorityPaths): string {
  return `${paths.authorityMarkerFile}.witness`;
}

function markerContents(marker: AuthorityMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

function markerHash(marker: AuthorityMarker): string {
  return createHash('sha256').update(markerContents(marker)).digest('hex');
}

function markerIdentity(paths: AuthorityPaths): string {
  return createHash('sha256').update(path.resolve(paths.authorityMarkerFile)).digest('hex');
}

function createAuthorityWitness(paths: AuthorityPaths, marker: AuthorityMarker): AuthorityWitness {
  return {
    schemaVersion: AUTHORITY_WITNESS_SCHEMA_VERSION,
    kind: 'authority_witness',
    canonicalAuthorityEstablished: true,
    markerIdentity: markerIdentity(paths),
    markerHash: markerHash(marker),
    marker,
  };
}

function validateAuthorityWitness(paths: AuthorityPaths, value: unknown): AuthorityWitness {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('authority witness must be an object');
  }
  const witness = value as Record<string, unknown>;
  const keys = [
    'schemaVersion',
    'kind',
    'canonicalAuthorityEstablished',
    'markerIdentity',
    'markerHash',
    'marker',
  ];
  if (Object.keys(witness).length !== keys.length || keys.some((key) => !Object.hasOwn(witness, key))) {
    throw new Error('authority witness has missing or unknown fields');
  }
  if (
    witness.schemaVersion !== AUTHORITY_WITNESS_SCHEMA_VERSION
    || witness.kind !== 'authority_witness'
    || witness.canonicalAuthorityEstablished !== true
  ) {
    throw new Error('unsupported authority witness schema');
  }
  if (witness.markerIdentity !== markerIdentity(paths)) {
    throw new Error('authority witness marker identity mismatch');
  }
  if (typeof witness.markerHash !== 'string' || !/^[a-f0-9]{64}$/.test(witness.markerHash)) {
    throw new Error('authority witness markerHash must be a lowercase SHA-256 hash');
  }
  const marker = validateAuthorityMarker(witness.marker);
  if (witness.markerHash !== markerHash(marker)) {
    throw new Error('authority witness marker hash mismatch');
  }
  return { ...witness, marker } as AuthorityWitness;
}

function readIsolatedRegularFile(filePath: string, label: string): Buffer {
  assertNoSymlinkComponents(filePath, true, label);
  const entry = fs.lstatSync(filePath);
  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error(`${label} must be an isolated regular file`);
  }
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = fs.fstatSync(descriptor);
    if (
      !metadata.isFile()
      || metadata.nlink !== 1
      || metadata.dev !== entry.dev
      || metadata.ino !== entry.ino
    ) {
      throw new Error(`${label} descriptor must reference the observed isolated regular file`);
    }
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function exactRegularFileContents(filePath: string, expected: Buffer): boolean {
  try {
    return readIsolatedRegularFile(filePath, 'authority quarantine evidence').equals(expected);
  } catch {
    return false;
  }
}

function quarantineCorruptAuthority(
  paths: AuthorityPaths,
  sourcePath: string,
  raw: Buffer,
  error: unknown,
): string {
  const sourceHash = createHash('sha256').update(raw).digest('hex');
  assertNoSymlinkComponents(sourcePath, false, 'authority quarantine source hierarchy');
  durableEnsureDirectory(paths.quarantineDir, 'authority quarantine hierarchy');
  const contents = Buffer.from(`${JSON.stringify({
    schemaVersion: 1,
    kind: 'corrupt_authority_state',
    sourcePath,
    sourceHash,
    rawBase64: raw.toString('base64'),
    error: error instanceof Error ? error.message : String(error),
  }, null, 2)}\n`);
  const basePath = path.join(paths.quarantineDir, `authority-corrupt-${sourceHash}.json`);
  try {
    fs.lstatSync(basePath);
    if (exactRegularFileContents(basePath, contents)) return basePath;
  } catch (existingError) {
    if ((existingError as NodeJS.ErrnoException).code === 'ENOENT') {
      writeFileAtomicDurable(basePath, contents.toString('utf8'));
      return basePath;
    }
    throw existingError;
  }
  const collisionPath = path.join(paths.quarantineDir, `authority-corrupt-${sourceHash}-${randomUUID()}.json`);
  writeFileAtomicDurable(collisionPath, contents.toString('utf8'));
  return collisionPath;
}

type WitnessRead =
  | { state: 'absent' }
  | { state: 'valid'; witness: AuthorityWitness; raw: Buffer }
  | { state: 'invalid'; raw: Buffer; error: unknown };

function readAuthorityWitness(paths: AuthorityPaths): WitnessRead {
  const witnessPath = authorityWitnessPath(paths);
  let raw: Buffer;
  try {
    raw = readIsolatedRegularFile(witnessPath, 'authority witness');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    let evidence: Buffer;
    try {
      const entry = fs.lstatSync(witnessPath);
      evidence = Buffer.from(JSON.stringify({
        entryType: entry.isSymbolicLink() ? 'symbolic_link' : entry.isFile() ? 'regular_file' : 'non_regular',
        mode: entry.mode,
        links: entry.nlink,
      }));
    } catch {
      evidence = Buffer.from(String(error));
    }
    return { state: 'invalid', raw: evidence, error };
  }
  try {
    return {
      state: 'valid',
      witness: validateAuthorityWitness(paths, JSON.parse(raw.toString('utf8'))),
      raw,
    };
  } catch (error) {
    return { state: 'invalid', raw, error };
  }
}

function corruptAuthorityState(
  paths: AuthorityPaths,
  sourcePath: string,
  raw: Buffer,
  error: unknown,
  interruptedMarker?: AuthorityMarker,
  interruptedPreviousMarker?: AuthorityMarker,
): AuthorityState {
  return {
    state: 'corrupt_canonical',
    marker: null,
    sourceHash: createHash('sha256').update(raw).digest('hex'),
    quarantinePath: quarantineCorruptAuthority(paths, sourcePath, raw, error),
    error: error instanceof Error ? error.message : String(error),
    ...(interruptedMarker ? { interruptedMarker } : {}),
    ...(interruptedPreviousMarker ? { interruptedPreviousMarker } : {}),
  };
}
function isValidInterruptedTransition(previous: AuthorityMarker, next: AuthorityMarker): boolean {
  if (next.authorityGeneration !== previous.authorityGeneration + 1) return false;
  if (previous.authority === 'legacy') {
    return next.authority === 'goal-v1' && next.businessMutationGeneration === 0;
  }
  if (next.authority === 'goal-v1') {
    return next.businessMutationGeneration === previous.businessMutationGeneration + 1
      && next.epoch === previous.epoch
      && next.sourceGeneration === previous.sourceGeneration
      && next.committedGeneration === previous.committedGeneration
      && next.manifestPath === previous.manifestPath
      && next.manifestHash === previous.manifestHash
      && next.cutoverAt === previous.cutoverAt;
  }
  return previous.businessMutationGeneration === 0
    && next.businessMutationGeneration === 0
    && next.epoch === previous.epoch
    && next.sourceGeneration === previous.sourceGeneration
    && next.committedGeneration === previous.committedGeneration
    && next.manifestPath === previous.manifestPath
    && next.manifestHash === previous.manifestHash
    && next.cutoverAt === previous.cutoverAt;
}

/** Absence is pristine legacy only when both marker and durable authority witness are absent. */
export function readAuthorityMarker(paths: AuthorityPaths): AuthorityState {
  const witness = readAuthorityWitness(paths);
  let raw: Buffer;
  try {
    raw = readIsolatedRegularFile(paths.authorityMarkerFile, 'authority marker');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (witness.state === 'absent') return { state: 'legacy', marker: null };
      if (witness.state === 'invalid') {
        return corruptAuthorityState(paths, authorityWitnessPath(paths), witness.raw, witness.error);
      }
      return corruptAuthorityState(
        paths,
        authorityWitnessPath(paths),
        witness.raw,
        new Error('authority marker is missing after canonical authority was established'),
        witness.witness.marker,
      );
    }
    let evidence: Buffer;
    try {
      const entry = fs.lstatSync(paths.authorityMarkerFile);
      evidence = Buffer.from(JSON.stringify({
        entryType: entry.isSymbolicLink() ? 'symbolic_link' : entry.isFile() ? 'regular_file' : 'non_regular',
        mode: entry.mode,
        links: entry.nlink,
      }));
    } catch {
      evidence = Buffer.from(String(error));
    }
    return corruptAuthorityState(paths, paths.authorityMarkerFile, evidence, error);
  }

  let marker: AuthorityMarker;
  try {
    marker = validateAuthorityMarker(JSON.parse(raw.toString('utf8')));
  } catch (error) {
    return corruptAuthorityState(paths, paths.authorityMarkerFile, raw, error);
  }

  if (witness.state === 'invalid') {
    return corruptAuthorityState(paths, authorityWitnessPath(paths), witness.raw, witness.error);
  }
  if (witness.state === 'valid') {
    if (witness.witness.markerHash !== createHash('sha256').update(raw).digest('hex')
      || witness.witness.markerHash !== markerHash(marker)
      || JSON.stringify(witness.witness.marker) !== JSON.stringify(marker)) {
      const interruptedMarker = isValidInterruptedTransition(marker, witness.witness.marker)
        ? witness.witness.marker
        : undefined;
      return corruptAuthorityState(
        paths,
        authorityWitnessPath(paths),
        witness.raw,
        new Error('authority witness and marker disagree'),
        interruptedMarker,
        interruptedMarker ? marker : undefined,
      );
    }
  } else {
    if (createHash('sha256').update(raw).digest('hex') !== markerHash(marker)) {
      return corruptAuthorityState(
        paths,
        paths.authorityMarkerFile,
        raw,
        new Error('authority marker contents are not in canonical form'),
      );
    }
    try {
      writeFileAtomicDurable(
        authorityWitnessPath(paths),
        `${JSON.stringify(createAuthorityWitness(paths, marker), null, 2)}\n`,
      );
    } catch (error) {
      return corruptAuthorityState(paths, paths.authorityMarkerFile, raw, error);
    }
  }

  return marker.authority === 'goal-v1'
    ? { state: 'canonical', marker }
    : { state: 'legacy', marker };
}

function writeWitnessThenMarker(paths: AuthorityPaths, marker: AuthorityMarker): void {
  const validated = validateAuthorityMarker(marker);
  const witness = createAuthorityWitness(paths, validated);
  writeFileAtomicDurable(authorityWitnessPath(paths), `${JSON.stringify(witness, null, 2)}\n`);
  writeFileAtomicDurable(paths.authorityMarkerFile, markerContents(validated));
}

function completeInterruptedMarkerWrite(paths: AuthorityPaths, marker: AuthorityMarker): void {
  const witness = readAuthorityWitness(paths);
  if (
    witness.state !== 'valid'
    || witness.witness.markerHash !== markerHash(marker)
    || JSON.stringify(witness.witness.marker) !== JSON.stringify(marker)
  ) {
    throw new Error('authority interruption recovery witness does not match the requested marker');
  }
  writeFileAtomicDurable(paths.authorityMarkerFile, markerContents(marker));
}

export function createCanonicalAuthorityMarker(params: {
  authorityGeneration: number;
  epoch: string;
  sourceGeneration: string;
  committedGeneration: string;
  manifestPath: string;
  manifestHash: string;
  cutoverAt: string;
}): CanonicalAuthorityMarker {
  return validateAuthorityMarker({
    schemaVersion: AUTHORITY_MARKER_SCHEMA_VERSION,
    kind: 'authority_marker',
    authority: 'goal-v1',
    authorityGeneration: params.authorityGeneration,
    epoch: params.epoch,
    sourceGeneration: params.sourceGeneration,
    committedGeneration: params.committedGeneration,
    manifestPath: params.manifestPath,
    manifestHash: params.manifestHash,
    businessMutationGeneration: 0,
    cutoverAt: params.cutoverAt,
    rolledBackAt: null,
  }) as CanonicalAuthorityMarker;
}

function readLockOwnerPid(ownerPath: string): number | null {
  try {
    const owner = JSON.parse(readIsolatedRegularFile(ownerPath, 'authority lock owner').toString('utf8')) as { pid?: unknown };
    return Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0 ? owner.pid as number : null;
  } catch {
    return null;
  }
}

declare const legacyWriteLeaseBrand: unique symbol;

/** Opaque proof that a specific legacy authority lock is active in the current call scope. */
export type LegacyWriteLease = {
  readonly [legacyWriteLeaseBrand]: never;
};

type LegacyWriteScope = {
  authorityMarkerPath: string;
  quarantinePath: string;
  lockPath: string;
};

type ActiveLegacyWriteLease = {
  active: boolean;
  scope: LegacyWriteScope;
};

const legacyWriteLeases = new WeakMap<LegacyWriteLease, ActiveLegacyWriteLease>();
const activeAuthorityLocks: Array<{ scope: LegacyWriteScope; allowReentry: boolean }> = [];
declare const authorityEpochLeaseBrand: unique symbol;
/** Opaque proof that the caller owns the active global migration epoch lock. */
export type AuthorityEpochLease = { readonly [authorityEpochLeaseBrand]: never };
const authorityEpochLeases = new WeakMap<AuthorityEpochLease, LegacyWriteScope>();

function legacyWriteScope(paths: AuthorityPaths): LegacyWriteScope {
  return {
    authorityMarkerPath: path.resolve(paths.authorityMarkerFile),
    quarantinePath: path.resolve(paths.quarantineDir),
    lockPath: path.resolve(paths.locksDir, 'migration-epoch.lock'),
  };
}

function sameLegacyWriteScope(left: LegacyWriteScope, right: LegacyWriteScope): boolean {
  return left.authorityMarkerPath === right.authorityMarkerPath
    && left.quarantinePath === right.quarantinePath
    && left.lockPath === right.lockPath;
}

function withAuthorityLock<T>(paths: AuthorityPaths, action: () => T, allowReentry = false): T {
  const scope = legacyWriteScope(paths);
  const lockPath = scope.lockPath;
  const activeLock = activeAuthorityLocks.find((active) => sameLegacyWriteScope(active.scope, scope));
  if (activeLock) {
    if (activeLock.allowReentry) return action();
    throw new Error(`migration epoch lock is already held: ${scope.lockPath}`);
  }

  durableEnsureDirectory(paths.locksDir, 'authority lock hierarchy');
  assertNoSymlinkComponents(lockPath, false, 'authority lock hierarchy');
  for (;;) {
    const lockResult = runAnchoredDirectoryMutation(paths.locksDir, path.basename(lockPath), 'publishLock');
    if (lockResult === 'created') break;
    assertNoSymlinkComponents(lockPath, true, 'authority lock hierarchy');
    const ownerPath = path.join(lockPath, 'owner.json');
    const ownerPid = readLockOwnerPid(ownerPath);
    if (ownerPid === null) {
      throw new Error(`migration epoch lock is published without a complete owner: ${lockPath}`);
    }
    try {
      process.kill(ownerPid, 0);
      throw new Error(`migration epoch lock is already held: ${lockPath}`);
    } catch (ownerError) {
      if ((ownerError as NodeJS.ErrnoException).code !== 'ESRCH') throw ownerError;
    }
    const ownerRaw = readIsolatedRegularFile(ownerPath, 'stale authority lock owner');
    durableEnsureDirectory(paths.quarantineDir, 'authority quarantine hierarchy');
    const quarantinePath = path.join(paths.quarantineDir, `migration-lock-orphan-${randomUUID()}.json`);
    writeFileAtomicDurable(quarantinePath, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'migration_lock_orphan',
      owner: JSON.parse(ownerRaw.toString('utf8')),
    }, null, 2)}\n`);
    runAnchoredDirectoryMutation(paths.locksDir, path.basename(lockPath), 'remove');
  }

  activeAuthorityLocks.push({ scope, allowReentry });
  try {
    return action();
  } finally {
    activeAuthorityLocks.pop();
    runAnchoredDirectoryMutation(paths.locksDir, path.basename(lockPath), 'remove');
  }
}
/** Holds the global migration epoch lock across multi-phase migration selection, staging, and cutover. */
export function withAuthorityEpochLock<T>(
  paths: AuthorityPaths,
  action: (lease: AuthorityEpochLease) => T,
): T {
  const scope = legacyWriteScope(paths);
  if (activeAuthorityLocks.some((active) => sameLegacyWriteScope(active.scope, scope))) {
    throw new Error(`migration epoch lock is already held: ${scope.lockPath}`);
  }
  return withAuthorityLock(paths, () => {
    const lease = Object.freeze({}) as AuthorityEpochLease;
    authorityEpochLeases.set(lease, scope);
    try {
      return action(lease);
    } finally {
      authorityEpochLeases.delete(lease);
    }
  });
}

/** Reenters an already-held epoch lock only with its opaque migration lease. */
export function withAuthorityEpochLockReentry<T>(
  paths: AuthorityPaths,
  lease: AuthorityEpochLease,
  action: () => T,
): T {
  const scope = legacyWriteScope(paths);
  const leaseScope = authorityEpochLeases.get(lease);
  const activeLock = activeAuthorityLocks.find((active) => sameLegacyWriteScope(active.scope, scope));
  if (!leaseScope || !sameLegacyWriteScope(leaseScope, scope) || !activeLock || activeLock.allowReentry) {
    throw new Error(`active migration epoch lease required: ${scope.lockPath}`);
  }
  activeLock.allowReentry = true;
  try {
    return action();
  } finally {
    activeLock.allowReentry = false;
  }
}

/** Internal assertion; callers must use withLegacyWriteAuthority to keep it fenced through their write. */
function assertLegacyWriteAuthority(paths: AuthorityPaths): void {
  const authority = readAuthorityMarker(paths);
  if (authority.state === 'legacy') return;
  if (authority.state === 'canonical') {
    throw new LegacyWriteAuthorityError(
      'legacy_write_rejected',
      `canonical authority generation ${authority.marker.authorityGeneration} owns business writes`,
    );
  }
  throw new LegacyWriteAuthorityError(
    'corrupt_canonical',
    `invalid authority state quarantined at ${authority.quarantinePath}; legacy fallback is disabled`,
  );
}

function assertActiveLegacyWriteLease(paths: AuthorityPaths, lease: LegacyWriteLease): void {
  const activeLease = legacyWriteLeases.get(lease);
  if (!activeLease?.active || !sameLegacyWriteScope(activeLease.scope, legacyWriteScope(paths))) {
    throw new LegacyWriteAuthorityError(
      'legacy_write_rejected',
      'legacy write lease is inactive or does not match the requested authority lock',
    );
  }
}

/** Holds the cutover fence across both authority validation and the complete legacy write. */
export function withLegacyWriteAuthority<T>(
  paths: AuthorityPaths,
  action: (lease: LegacyWriteLease) => T,
): T {
  return withAuthorityLock(paths, () => {
    assertLegacyWriteAuthority(paths);
    const lease = Object.freeze({}) as LegacyWriteLease;
    const activeLease: ActiveLegacyWriteLease = {
      active: true,
      scope: legacyWriteScope(paths),
    };
    legacyWriteLeases.set(lease, activeLease);
    try {
      return action(lease);
    } finally {
      activeLease.active = false;
    }
  });
}

/**
 * Reuses only an active lease for this exact authority lock. A missing lease
 * starts a new, independently fenced legacy write.
 */
export function withLegacyWriteLease<T>(
  paths: AuthorityPaths,
  lease: LegacyWriteLease | undefined,
  action: (activeLease: LegacyWriteLease) => T,
): T {
  if (lease === undefined) return withLegacyWriteAuthority(paths, action);
  assertActiveLegacyWriteLease(paths, lease);
  return action(lease);
}

export type CanonicalCutoverParams = {
  expectedAuthorityGeneration: number;
  expectedEpoch: string | null;
  expectedBusinessMutationGeneration: 0;
  epoch: string;
  sourceGeneration: string;
  committedGeneration: string;
  manifestPath: string;
  manifestHash: string;
  cutoverAt: string;
  prepareCanonicalState?: () => void;
};

function assertLegacyTransitionPrecondition(
  state: AuthorityState,
  expectedAuthorityGeneration: number,
  expectedEpoch: string | null,
  expectedBusinessMutationGeneration: 0,
): void {
  if (expectedBusinessMutationGeneration !== 0) {
    throw new Error('cutover requires expectedBusinessMutationGeneration === 0');
  }
  if (state.state !== 'legacy') {
    throw new Error(`legacy authority required for cutover; observed ${state.state}`);
  }
  const observedGeneration = state.marker?.authorityGeneration ?? 0;
  const observedEpoch = state.marker?.epoch ?? null;
  const observedBusinessMutationGeneration = state.marker?.businessMutationGeneration ?? 0;
  if (
    observedGeneration !== expectedAuthorityGeneration
    || observedEpoch !== expectedEpoch
    || observedBusinessMutationGeneration !== 0
  ) {
    throw new Error(
      `cutover authority precondition conflict: expected generation ${expectedAuthorityGeneration} epoch ${String(expectedEpoch)} business mutation generation 0, observed generation ${observedGeneration} epoch ${String(observedEpoch)} business mutation generation ${observedBusinessMutationGeneration}`,
    );
  }
}

function sameMarker(left: AuthorityMarker, right: AuthorityMarker): boolean {
  return markerHash(left) === markerHash(right) && JSON.stringify(left) === JSON.stringify(right);
}
/** Holds the authority lock while a caller verifies one exact canonical generation. */
export function withCanonicalAuthorityFence<T>(
  paths: AuthorityPaths,
  expectedAuthorityGeneration: number,
  action: (marker: CanonicalAuthorityMarker) => T,
): T {
  return withAuthorityLock(paths, () => {
    const initial = readAuthorityMarker(paths);
    if (initial.state !== 'canonical' || initial.marker.authorityGeneration !== expectedAuthorityGeneration) {
      throw new Error(`canonical authority generation ${expectedAuthorityGeneration} required for fenced verification`);
    }
    const result = action(initial.marker);
    const rechecked = readAuthorityMarker(paths);
    if (rechecked.state !== 'canonical' || !sameMarker(rechecked.marker, initial.marker)) {
      throw new Error('canonical authority changed during fenced verification');
    }
    return result;
  });
}

/** Commits canonical authority last, after the fenced canonical-state preparation succeeds. */
export function commitCanonicalAuthorityCutover(
  paths: AuthorityPaths,
  params: CanonicalCutoverParams,
): CanonicalAuthorityMarker {
  return withAuthorityLock(paths, () => {
    if (params.expectedBusinessMutationGeneration !== 0) {
      throw new Error('cutover requires expectedBusinessMutationGeneration === 0');
    }
    const marker = createCanonicalAuthorityMarker({
      authorityGeneration: params.expectedAuthorityGeneration + 1,
      epoch: params.epoch,
      sourceGeneration: params.sourceGeneration,
      committedGeneration: params.committedGeneration,
      manifestPath: params.manifestPath,
      manifestHash: params.manifestHash,
      cutoverAt: params.cutoverAt,
    });
    const initial = readAuthorityMarker(paths);
    if (
      initial.state === 'corrupt_canonical'
      && initial.interruptedMarker
      && sameMarker(initial.interruptedMarker, marker)
    ) {
      params.prepareCanonicalState?.();
      const rechecked = readAuthorityMarker(paths);
      if (
        rechecked.state !== 'corrupt_canonical'
        || !rechecked.interruptedMarker
        || !sameMarker(rechecked.interruptedMarker, marker)
      ) {
        throw new Error('authority interruption changed during cutover recovery');
      }
      completeInterruptedMarkerWrite(paths, marker);
      return marker;
    }
    assertLegacyTransitionPrecondition(
      initial,
      params.expectedAuthorityGeneration,
      params.expectedEpoch,
      params.expectedBusinessMutationGeneration,
    );
    params.prepareCanonicalState?.();
    assertLegacyTransitionPrecondition(
      readAuthorityMarker(paths),
      params.expectedAuthorityGeneration,
      params.expectedEpoch,
      params.expectedBusinessMutationGeneration,
    );
    writeWitnessThenMarker(paths, marker);
    return marker;
  });
}

export type CanonicalRollbackParams = {
  expectedAuthorityGeneration: number;
  expectedEpoch: string;
  expectedBusinessMutationGeneration: 0;
  rolledBackAt: string;
  validateEligibility?: () => void;
};

/** Rolls back only the exact, pre-business-mutation canonical generation requested by the caller. */
export function rollbackCanonicalAuthority(
  paths: AuthorityPaths,
  params: CanonicalRollbackParams,
): RolledBackAuthorityMarker {
  return withAuthorityLock(paths, () => {
    if (params.expectedBusinessMutationGeneration !== 0) {
      throw new Error('rollback_boundary_passed: rollback unconditionally requires expected business mutation generation zero');
    }
    const initial = readAuthorityMarker(paths);
    if (
      initial.state === 'corrupt_canonical'
      && initial.interruptedMarker?.authority === 'legacy'
      && initial.interruptedMarker.authorityGeneration === params.expectedAuthorityGeneration + 1
      && initial.interruptedMarker.epoch === params.expectedEpoch
      && initial.interruptedMarker.businessMutationGeneration === 0
      && initial.interruptedMarker.rolledBackAt === params.rolledBackAt
    ) {
      params.validateEligibility?.();
      completeInterruptedMarkerWrite(paths, initial.interruptedMarker);
      return initial.interruptedMarker;
    }

    const readExpectedMarker = (): CanonicalAuthorityMarker => {
      const state = readAuthorityMarker(paths);
      if (state.state !== 'canonical') {
        throw new Error(`canonical authority required for rollback; observed ${state.state}`);
      }
      if (
        state.marker.authorityGeneration !== params.expectedAuthorityGeneration
        || state.marker.epoch !== params.expectedEpoch
      ) {
        throw new Error('rollback epoch or authority generation conflict');
      }
      if (state.marker.businessMutationGeneration !== 0) {
        throw new Error('rollback_boundary_passed: canonical business mutation was recorded; roll forward only');
      }
      return state.marker;
    };

    readExpectedMarker();
    params.validateEligibility?.();
    const marker = readExpectedMarker();
    const rolledBack = validateAuthorityMarker({
      ...marker,
      authority: 'legacy',
      authorityGeneration: marker.authorityGeneration + 1,
      businessMutationGeneration: 0,
      rolledBackAt: params.rolledBackAt,
    }) as RolledBackAuthorityMarker;
    writeWitnessThenMarker(paths, rolledBack);
    return rolledBack;
  });
}

/** Canonical mutation entrypoints call this before committing post-migration business state. */
export function recordCanonicalBusinessMutation(paths: ZigrixPaths, expectedAuthorityGeneration: number): CanonicalAuthorityMarker {
  return withAuthorityLock(paths, () => {
    const state = readAuthorityMarker(paths);
    if (
      state.state === 'corrupt_canonical'
      && state.interruptedMarker?.authority === 'goal-v1'
      && state.interruptedMarker.authorityGeneration === expectedAuthorityGeneration + 1
    ) {
      completeInterruptedMarkerWrite(paths, state.interruptedMarker);
      return state.interruptedMarker;
    }
    if (state.state !== 'canonical') throw new Error(`canonical authority required; observed ${state.state}`);
    if (state.marker.authorityGeneration !== expectedAuthorityGeneration) {
      throw new Error(`authority generation conflict: expected ${expectedAuthorityGeneration}, observed ${state.marker.authorityGeneration}`);
    }
    const marker: CanonicalAuthorityMarker = {
      ...state.marker,
      authorityGeneration: expectedAuthorityGeneration + 1,
      businessMutationGeneration: state.marker.businessMutationGeneration + 1,
    };
    writeWitnessThenMarker(paths, marker);
    return marker;
  });
}

/** Initializes native authority only for an empty store, under the migration epoch fence. */
export function initializeNativeAuthority(
  paths: ZigrixPaths,
  creation: { operationId: string; goalId: string; requestHash: string; createdAt: string },
): CanonicalAuthorityMarker {
  return withAuthorityLock(paths, () => {
    const state = readAuthorityMarker(paths);
    if (state.state === 'canonical') return state.marker;
    if (state.state === 'legacy' && state.marker !== null) {
      throw new Error('legacy_migration_required: rolled-back legacy authority cannot be implicitly replaced');
    }
    const manifest = { schemaVersion: 1, kind: 'native_authority_manifest', ...creation };
    const bytes = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestHash = createHash('sha256').update(bytes).digest('hex');
    const marker = createCanonicalAuthorityMarker({
      authorityGeneration: 1,
      epoch: `native-${manifestHash}`,
      sourceGeneration: createHash('sha256').update('zigrix:native-empty-source:v1').digest('hex'),
      committedGeneration: manifestHash,
      manifestPath: 'native-authority-manifest.json',
      manifestHash,
      cutoverAt: creation.createdAt,
    });
    if (state.state === 'corrupt_canonical' && (
      state.interruptedMarker === undefined || !sameMarker(state.interruptedMarker, marker)
    )) {
      throw new Error('corrupt_canonical: native initialization cannot replace unproven authority');
    }
    for (const directory of [
      paths.goalsDir, paths.tasksDir, paths.dispatchAttemptsDir, paths.repositoriesDir,
      paths.worktreesDir, paths.evidenceDir, paths.promptsDir, paths.runsDir,
      path.join(paths.baseDir, 'task-plans'),
    ]) {
      assertNoSymlinkComponents(directory, true, 'native authority business state');
      try {
        if (fs.readdirSync(directory).length !== 0) {
          throw new Error(`legacy_migration_required: existing business state must be explicitly migrated: ${directory}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    for (const filePath of [paths.eventsFile, paths.indexFile]) {
      try {
        fs.lstatSync(filePath);
        throw new Error(`legacy_migration_required: existing legacy state must be explicitly migrated: ${filePath}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const manifestPath = path.join(paths.baseDir, marker.manifestPath);
    try {
      if (readIsolatedRegularFile(manifestPath, 'native authority manifest').toString('utf8') !== bytes) {
        throw new Error('corrupt_canonical: native authority manifest belongs to a different creation');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      writeFileAtomicDurable(manifestPath, bytes);
    }
    if (state.state === 'corrupt_canonical') completeInterruptedMarkerWrite(paths, marker);
    else writeWitnessThenMarker(paths, marker);
    return marker;
  });
}

/**
 * Trusted canonical entrypoints use this fail-closed boundary when they do not
 * have a caller-supplied marker generation. Legacy authority is a no-op;
 * corrupt authority never falls back.
 */
export function recordCanonicalBusinessMutationBoundary(paths: ZigrixPaths): CanonicalAuthorityMarker | null {
  return withAuthorityLock(paths, () => {
    const state = readAuthorityMarker(paths);
    if (state.state === 'legacy') return null;
    if (state.state === 'corrupt_canonical') {
      throw new Error(
        `corrupt canonical authority quarantined at ${state.quarantinePath}; legacy fallback is disabled`,
      );
    }
    const marker: CanonicalAuthorityMarker = {
      ...state.marker,
      authorityGeneration: state.marker.authorityGeneration + 1,
      businessMutationGeneration: state.marker.businessMutationGeneration + 1,
    };
    writeWitnessThenMarker(paths, marker);
    return marker;
  });
}
