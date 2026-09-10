import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  ActorContextAuthority,
  ActorContextError,
  deriveActorAuthorityFloorFile,
  withFencedFileLock,
} from '../src/state/actor-context.js';
import type { ActorKind } from '../src/state/control-plane-schema.js';

const NOW = new Date('2026-07-13T12:00:00.000Z');
const ISSUER_SECRET = 'actor-context-test-secret-at-least-32-bytes';

function makeAuthority(nonceLedgerFile?: string, authorityFloorFile?: string): {
  authority: ActorContextAuthority;
  nonceLedgerFile: string;
} {
  const ledgerFile = nonceLedgerFile ?? path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-')),
    'ledger',
    'state',
    'nonces.json',
  );
  return {
    authority: new ActorContextAuthority({
      issuers: {
        'api-service': {
          secret: ISSUER_SECRET,
          allowedActorKinds: ['administrator'],
        },
      },
      nonceLedgerFile: ledgerFile,
      authorityFloorFile: authorityFloorFile ?? deriveActorAuthorityFloorFile(ledgerFile),
      now: () => NOW,
      nonceFactory: () => 'durable-test-nonce',
    }),
    nonceLedgerFile: ledgerFile,
  };
}

function makeCapabilityAuthority(): ActorContextAuthority {
  let nonce = 0;
  const nonceLedgerFile = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-capability-')),
    'ledger',
    'state',
    'nonces.json',
  );
  return new ActorContextAuthority({
    issuers: {
      'control-service': {
        secret: ISSUER_SECRET,
        allowedActorKinds: ['administrator', 'coordinator', 'supervisor', 'runtime', 'adapter'],
      },
    },
    nonceLedgerFile,
    authorityFloorFile: deriveActorAuthorityFloorFile(nonceLedgerFile),
    now: () => NOW,
    nonceFactory: () => `capability-nonce-${nonce += 1}`,
  });
}

function issueCleanup(
  authority: ActorContextAuthority,
  actorKind: ActorKind,
  principalId = `${actorKind}-1`,
  bindingGeneration = 1,
) {
  return authority.issue({
    issuer: 'control-service',
    actorKind,
    principalId,
    bindingGeneration,
    goalId: 'goal-1',
    allowedOperation: 'authorize_cleanup',
    operationId: `cleanup-${actorKind}-${principalId}-${bindingGeneration}`,
    ttlMs: 60_000,
  });
}
function authorityAnchorPath(nonceLedgerFile: string): string {
  const resolved = path.resolve(nonceLedgerFile);
  const digest = createHash('sha256').update(resolved).digest('hex');
  return path.join(path.dirname(path.dirname(resolved)), `.zigrix-actor-authority-${digest}.json`);
}
function authorityFloorPath(nonceLedgerFile: string): string {
  return deriveActorAuthorityFloorFile(nonceLedgerFile);
}

function currentProcessIdentity(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-process-identity-'));
  const lockPath = path.join(directory, 'identity.lock');
  let identity = '';
  withFencedFileLock(
    lockPath,
    {
      now: () => NOW,
      recoverySafe: () => true,
      busyError: (message) => new Error(message),
      unsafeRecoveryError: (message) => new Error(message),
    },
    () => {
      identity = (JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { processIdentity: string }).processIdentity;
    },
  );
  return identity;
}

function writeLockOwner(lockPath: string, token: string, processIdentity: string): string {
  const ownerPath = `${lockPath}.owner.${token}`;
  fs.writeFileSync(
    ownerPath,
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'fenced_file_lock_owner',
      pid: process.pid,
      processIdentity,
      token,
      acquiredAt: new Date(NOW.getTime() - 120_000).toISOString(),
      leaseExpiresAt: new Date(NOW.getTime() - 60_000).toISOString(),
    }, null, 2)}\n`,
    'utf8',
  );
  fs.linkSync(ownerPath, lockPath);
  return ownerPath;
}

function replaceWithDifferentEmptyLedger(nonceLedgerFile: string): string {
  const ledger = JSON.parse(fs.readFileSync(nonceLedgerFile, 'utf8')) as {
    ledgerId: string;
  };
  const replacementId = ledger.ledgerId === '0'.repeat(32) ? '1'.repeat(32) : '0'.repeat(32);
  fs.writeFileSync(
    nonceLedgerFile,
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'actor_nonce_ledger',
      ledgerId: replacementId,
      nonces: {},
      minimumGenerations: {},
    }, null, 2)}\n`,
    'utf8',
  );
  return replacementId;
}

function actorLedgerErrorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof ActorContextError) return error.code;
    throw error;
  }
  throw new Error('Expected ActorContextAuthority operation to fail');
}
function captureFailure(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('Expected action to fail');
}

function installLiveLedgerLock(nonceLedgerFile: string): () => void {
  const token = 'a'.repeat(32);
  const lockPath = `${nonceLedgerFile}.lock`;
  const ownerPath = `${lockPath}.owner.${token}`;
  fs.writeFileSync(
    ownerPath,
    `${JSON.stringify({
      schemaVersion: 1,
      kind: 'fenced_file_lock_owner',
      pid: process.pid,
      processIdentity: currentProcessIdentity(),
      token,
      acquiredAt: NOW.toISOString(),
      leaseExpiresAt: null,
    }, null, 2)}\n`,
    'utf8',
  );
  fs.linkSync(ownerPath, lockPath);
  return () => {
    fs.rmSync(lockPath, { force: true });
    fs.rmSync(ownerPath, { force: true });
  };
}

function issuePause(authority: ActorContextAuthority, operationId: string, bindingGeneration = 1) {
  return authority.issue({
    actorKind: 'administrator',
    principalId: 'administrator-1',
    bindingGeneration,
    goalId: 'goal-1',
    allowedOperation: 'pause',
    operationId,
    issuer: 'api-service',
    ttlMs: 60_000,
  });
}

describe('ActorContextAuthority durable ledger identity', () => {
  it('rejects a different-ledger replacement before a consumed nonce can be replayed', () => {
    const { authority, nonceLedgerFile } = makeAuthority();
    const operationId = 'operation-replay';
    const actor = issuePause(authority, operationId);
    const scope = {
      goalId: 'goal-1',
      allowedOperation: 'pause' as const,
      operationId,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    };

    expect(authority.verify(actor, scope).replayed).toBe(false);
    const replacementId = replaceWithDifferentEmptyLedger(nonceLedgerFile);

    expect(actorLedgerErrorCode(() => authority.verify(actor, scope))).toBe('actor_ledger_corrupt');
    expect(JSON.parse(fs.readFileSync(nonceLedgerFile, 'utf8'))).toMatchObject({
      ledgerId: replacementId,
      nonces: {},
    });
  });

  it('rejects a different-ledger replacement before a revoked generation can be reused', () => {
    const { authority, nonceLedgerFile } = makeAuthority();
    const actor = issuePause(authority, 'operation-revoked');
    authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2);
    const replacementId = replaceWithDifferentEmptyLedger(nonceLedgerFile);

    expect(
      actorLedgerErrorCode(() =>
        authority.verify(actor, {
          goalId: 'goal-1',
          allowedOperation: 'pause',
          operationId: 'operation-revoked',
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }),
      ),
    ).toBe('actor_ledger_corrupt');
    expect(JSON.parse(fs.readFileSync(nonceLedgerFile, 'utf8'))).toMatchObject({
      ledgerId: replacementId,
      minimumGenerations: {},
      nonces: {},
    });
  });

  it('accepts a restart bound to the same durable ledger identity', () => {
    const first = makeAuthority();
    const operationId = 'operation-restart';
    const actor = issuePause(first.authority, operationId);
    const scope = {
      goalId: 'goal-1',
      allowedOperation: 'pause' as const,
      operationId,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    };
    expect(first.authority.verify(actor, scope).replayed).toBe(false);

    const restarted = makeAuthority(first.nonceLedgerFile).authority;
    expect(restarted.verify(actor, { ...scope, allowOperationReplay: true }).replayed).toBe(true);
  });

  it('rejects same-identity ledger substitution for both a live authority and a restart', () => {
    const first = makeAuthority();
    const operationId = 'operation-same-identity-substitution';
    const actor = issuePause(first.authority, operationId);
    const scope = {
      goalId: 'goal-1',
      allowedOperation: 'pause' as const,
      operationId,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
      allowOperationReplay: true,
    };
    expect(first.authority.verify(actor, scope).replayed).toBe(false);

    const substituted = JSON.parse(fs.readFileSync(first.nonceLedgerFile, 'utf8')) as {
      ledgerId: string;
      nonces: Record<string, unknown>;
    };
    substituted.nonces = {};
    fs.writeFileSync(first.nonceLedgerFile, `${JSON.stringify(substituted, null, 2)}\n`, 'utf8');

    expect(actorLedgerErrorCode(() => first.authority.verify(actor, scope))).toBe('actor_ledger_corrupt');
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
    expect(JSON.parse(fs.readFileSync(first.nonceLedgerFile, 'utf8'))).toMatchObject({
      ledgerId: substituted.ledgerId,
      nonces: {},
    });
  });

  it('rejects deletion and byte-for-byte ledger recreation across restart', () => {
    const first = makeAuthority();
    const operationId = 'operation-recreated-ledger';
    const actor = issuePause(first.authority, operationId);
    const scope = {
      goalId: 'goal-1',
      allowedOperation: 'pause' as const,
      operationId,
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
      allowOperationReplay: true,
    };
    expect(first.authority.verify(actor, scope).replayed).toBe(false);

    const original = fs.readFileSync(first.nonceLedgerFile);
    fs.unlinkSync(first.nonceLedgerFile);
    expect(actorLedgerErrorCode(() => first.authority.verify(actor, scope))).toBe('actor_ledger_corrupt');
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
    expect(fs.existsSync(first.nonceLedgerFile)).toBe(false);

    fs.writeFileSync(first.nonceLedgerFile, original);
    expect(actorLedgerErrorCode(() => first.authority.verify(actor, scope))).toBe('actor_ledger_corrupt');
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });

  it('rejects a copied authority pair after its parent directory identity is swapped', () => {
    const first = makeAuthority();
    const parent = path.dirname(first.nonceLedgerFile);
    const displacedParent = `${parent}-displaced`;
    const ledgerName = path.basename(first.nonceLedgerFile);
    const markerName = `${ledgerName}.initialized`;
    const ledgerContents = fs.readFileSync(first.nonceLedgerFile);
    const markerContents = fs.readFileSync(`${first.nonceLedgerFile}.initialized`);

    fs.renameSync(parent, displacedParent);
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(parent, ledgerName), ledgerContents);
    fs.writeFileSync(path.join(parent, markerName), markerContents);

    expect(
      actorLedgerErrorCode(() =>
        first.authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2),
      ),
    ).toBe('actor_ledger_corrupt');
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });

  it('does not initialize through a live ledger lock after ledger deletion', () => {
    const first = makeAuthority();
    fs.unlinkSync(first.nonceLedgerFile);
    const removeLiveLock = installLiveLedgerLock(first.nonceLedgerFile);
    try {
      expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_busy');
      expect(fs.existsSync(first.nonceLedgerFile)).toBe(false);
    } finally {
      removeLiveLock();
    }

    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
    expect(fs.existsSync(first.nonceLedgerFile)).toBe(false);
  });

  it('detects theft of a live fenced lock before reporting the protected action successful', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-lock-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const thiefToken = 'b'.repeat(32);
    const thiefOwnerPath = `${lockPath}.owner.${thiefToken}`;
    expect(() =>
      withFencedFileLock(
        lockPath,
        {
          now: () => NOW,
          recoverySafe: () => true,
          busyError: (message) => new ActorContextError('actor_ledger_busy', message),
          unsafeRecoveryError: (message) => new ActorContextError('actor_ledger_busy', message),
        },
        () => {
          fs.unlinkSync(lockPath);
          fs.writeFileSync(
            thiefOwnerPath,
            `${JSON.stringify({
              schemaVersion: 1,
              kind: 'fenced_file_lock_owner',
              pid: process.pid,
              processIdentity: currentProcessIdentity(),
              token: thiefToken,
              acquiredAt: NOW.toISOString(),
              leaseExpiresAt: null,
            }, null, 2)}\n`,
            'utf8',
          );
          fs.linkSync(thiefOwnerPath, lockPath);
        },
      ),
    ).toThrow(expect.objectContaining({ code: 'actor_ledger_busy' }));
    fs.rmSync(lockPath, { force: true });
    fs.rmSync(thiefOwnerPath, { force: true });
  });
  it('domain-separates attestations from an independent ledger using the same issuer secret', () => {
    const first = makeAuthority();
    const second = makeAuthority();
    const actor = issuePause(first.authority, 'operation-domain-separated');

    expect(
      actorLedgerErrorCode(() =>
        second.authority.verify(actor, {
          goalId: 'goal-1',
          allowedOperation: 'pause',
          operationId: 'operation-domain-separated',
          currentBindingGeneration: 1,
          requestHash: '0'.repeat(64),
        }),
      ),
    ).toBe('actor_signature_invalid');
  });

  it('rejects pair deletion instead of silently bootstrapping after authority creation', () => {
    const first = makeAuthority();
    fs.unlinkSync(first.nonceLedgerFile);
    fs.unlinkSync(`${first.nonceLedgerFile}.initialized`);

    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
    expect(fs.existsSync(first.nonceLedgerFile)).toBe(false);
    expect(fs.existsSync(authorityAnchorPath(first.nonceLedgerFile))).toBe(true);
  });

  it('rejects byte-for-byte replacement of the matching ledger and marker pair', () => {
    const first = makeAuthority();
    const markerPath = `${first.nonceLedgerFile}.initialized`;
    const ledgerContents = fs.readFileSync(first.nonceLedgerFile);
    const markerContents = fs.readFileSync(markerPath);
    fs.unlinkSync(first.nonceLedgerFile);
    fs.unlinkSync(markerPath);
    fs.writeFileSync(first.nonceLedgerFile, ledgerContents);
    fs.writeFileSync(markerPath, markerContents);

    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });

  it('rejects a same-ledger-id and same-head rollback with an old exact ledger hash', () => {
    const first = makeAuthority();
    const markerPath = `${first.nonceLedgerFile}.initialized`;
    const oldLedger = fs.readFileSync(first.nonceLedgerFile);
    const oldMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      committedHead: number;
      pendingLedgerHead: number | null;
      pendingLedgerHash: string | null;
    };
    const actor = issuePause(first.authority, 'operation-head-rollback');
    first.authority.verify(actor, {
      goalId: 'goal-1',
      allowedOperation: 'pause',
      operationId: 'operation-head-rollback',
      currentBindingGeneration: 1,
      requestHash: '0'.repeat(64),
    });
    const committedAnchor = JSON.parse(
      fs.readFileSync(authorityAnchorPath(first.nonceLedgerFile), 'utf8'),
    ) as { committedHead: number };
    oldMarker.committedHead = committedAnchor.committedHead;

    fs.writeFileSync(first.nonceLedgerFile, oldLedger);
    fs.writeFileSync(markerPath, `${JSON.stringify(oldMarker, null, 2)}\n`, 'utf8');
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });
  it('rejects a coherent ledger, marker, and anchor rollback below the independent floor', () => {
    const first = makeAuthority();
    const markerPath = `${first.nonceLedgerFile}.initialized`;
    const anchorPath = authorityAnchorPath(first.nonceLedgerFile);
    const oldLedger = fs.readFileSync(first.nonceLedgerFile);
    const oldMarker = fs.readFileSync(markerPath);
    const oldAnchor = fs.readFileSync(anchorPath);
    const actor = issuePause(first.authority, 'operation-coherent-rollback');
    first.authority.verify(actor, {
      goalId: 'goal-1',
      allowedOperation: 'pause',
      operationId: actor.operationId,
      currentBindingGeneration: 1,
      requestHash: '5'.repeat(64),
    });

    fs.writeFileSync(first.nonceLedgerFile, oldLedger);
    fs.writeFileSync(markerPath, oldMarker);
    fs.writeFileSync(anchorPath, oldAnchor);

    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });

  it('rejects byte-for-byte substitution of the independent authority floor', () => {
    const first = makeAuthority();
    const floorPath = authorityFloorPath(first.nonceLedgerFile);
    const floorContents = fs.readFileSync(floorPath);
    fs.unlinkSync(floorPath);
    fs.writeFileSync(floorPath, floorContents);

    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });
  it('rejects floor replacement even when the filesystem reuses its device, inode, and birth time', () => {
    const first = makeAuthority();
    const floorPath = authorityFloorPath(first.nonceLedgerFile);
    const original = fs.lstatSync(floorPath, { bigint: true });
    const contents = fs.readFileSync(floorPath);
    fs.unlinkSync(floorPath);
    fs.writeFileSync(floorPath, contents);
    const replacement = fs.lstatSync(floorPath, { bigint: true });
    const lstat = fs.lstatSync;
    const fstat = fs.fstatSync;
    let descriptorObservations = 0;
    // Model legal inode reuse deterministically, not allocator or clock timing.
    // Everything but allocation identity still comes from the real replacement.
    const reusedIdentity = (stat: fs.BigIntStats): fs.BigIntStats => {
      if (stat.dev !== replacement.dev || stat.ino !== replacement.ino) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        dev: original.dev,
        ino: original.ino,
        birthtimeNs: original.birthtimeNs,
      }) as fs.BigIntStats;
    };
    const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
      const stat = Reflect.apply(lstat, fs, args) as fs.BigIntStats;
      return typeof stat.ino === 'bigint' ? reusedIdentity(stat) : stat;
    }) as typeof fs.lstatSync);
    const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: unknown[]) => {
      const stat = Reflect.apply(fstat, fs, args) as fs.BigIntStats;
      if (stat.dev === replacement.dev && stat.ino === replacement.ino) descriptorObservations += 1;
      return typeof stat.ino === 'bigint' ? reusedIdentity(stat) : stat;
    }) as typeof fs.fstatSync);
    try {
      expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
      expect(actorLedgerErrorCode(() => issuePause(first.authority, 'reused-floor'))).toBe('actor_ledger_corrupt');
      expect(descriptorObservations).toBeGreaterThan(0);
      expect(fs.readFileSync(floorPath)).toEqual(contents);
    } finally {
      lstatSpy.mockRestore();
      fstatSpy.mockRestore();
    }
  });

  it.each(['floorIdentity', 'floorParentIdentity'] as const)(
    'rejects missing, malformed, or substituted %s generations without rewriting the floor',
    (identityField) => {
      const first = makeAuthority();
      const floorPath = authorityFloorPath(first.nonceLedgerFile);
      const record = JSON.parse(fs.readFileSync(floorPath, 'utf8')) as Record<
        typeof identityField, { dev: string; ino: string; generation?: string }
      >;
      const originalGeneration = record[identityField].generation;
      expect(originalGeneration).toMatch(/^[0-9a-f]{64}$/);
      for (const generation of [undefined, '', 'not-a-generation', originalGeneration === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64)]) {
        record[identityField].generation = generation;
        const contents = `${JSON.stringify(record)}\n`;
        fs.writeFileSync(floorPath, contents);
        expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
        expect(fs.readFileSync(floorPath, 'utf8')).toBe(contents);
      }
    },
  );

  it('rejects a replacement recovery directory even when the original floor inode survives', () => {
    const first = makeAuthority();
    const floorPath = authorityFloorPath(first.nonceLedgerFile);
    const parent = path.dirname(floorPath);
    const displaced = `${parent}-displaced`;
    fs.renameSync(parent, displaced);
    fs.mkdirSync(parent);
    fs.renameSync(path.join(displaced, path.basename(floorPath)), floorPath);
    expect(actorLedgerErrorCode(() => makeAuthority(first.nonceLedgerFile))).toBe('actor_ledger_corrupt');
  });

  it('recovers an authenticated old ledger head without replacing generation identities', () => {
    const first = makeAuthority();
    const markerPath = `${first.nonceLedgerFile}.initialized`;
    const floorPath = authorityFloorPath(first.nonceLedgerFile);
    const oldLedger = fs.readFileSync(first.nonceLedgerFile);
    const oldAnchor = fs.readFileSync(authorityAnchorPath(first.nonceLedgerFile));
    const oldFloor = fs.readFileSync(floorPath);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      committedHead: number;
      pendingLedgerHead: number | null;
      pendingLedgerHash: string | null;
    };
    fs.writeFileSync(markerPath, `${JSON.stringify({
      ...marker,
      pendingLedgerHead: marker.committedHead + 1,
      pendingLedgerHash: createHash('sha256').update('unpublished next ledger').digest('hex'),
    }, null, 2)}\n`);

    const recovered = makeAuthority(first.nonceLedgerFile).authority;
    expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toEqual(marker);
    expect(fs.readFileSync(first.nonceLedgerFile)).toEqual(oldLedger);
    expect(fs.readFileSync(authorityAnchorPath(first.nonceLedgerFile))).toEqual(oldAnchor);
    expect(fs.readFileSync(floorPath)).toEqual(oldFloor);
    recovered.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2);
    expect(actorLedgerErrorCode(() => recovered.verify(issuePause(recovered, 'old-head'), {
      goalId: 'goal-1',
      allowedOperation: 'pause',
      operationId: 'old-head',
      currentBindingGeneration: 1,
      requestHash: '8'.repeat(64),
    }))).toBe('actor_generation_revoked');
    makeAuthority(first.nonceLedgerFile);
  });

  it('rejects same-domain and substituted configured authority-floor paths', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-floor-boundary-'));
    const nonceLedgerFile = path.join(root, 'ledger', 'state', 'nonces.json');
    const derived = deriveActorAuthorityFloorFile(nonceLedgerFile);
    const anchorParent = path.dirname(path.dirname(path.resolve(nonceLedgerFile)));
    expect(path.dirname(path.dirname(derived))).toBe(path.dirname(anchorParent));

    const invalidPaths = [
      path.join(anchorParent, '.zigrix-actor-recovery-floor-v1', 'floor.jsonl'),
      `${derived}.substituted`,
    ];
    for (const invalidPath of invalidPaths) {
      expect(actorLedgerErrorCode(() => makeAuthority(nonceLedgerFile, invalidPath))).toBe(
        'actor_ledger_corrupt',
      );
    }
    expect(fs.existsSync(nonceLedgerFile)).toBe(false);
    expect(fs.existsSync(derived)).toBe(false);
  });

  it('rejects live marker loss and corruption without repairing it', () => {
    const missing = makeAuthority();
    fs.unlinkSync(`${missing.nonceLedgerFile}.initialized`);
    expect(
      actorLedgerErrorCode(() =>
        missing.authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2),
      ),
    ).toBe('actor_ledger_corrupt');

    const corrupt = makeAuthority();
    fs.writeFileSync(`${corrupt.nonceLedgerFile}.initialized`, '{not-json}\n', 'utf8');
    expect(
      actorLedgerErrorCode(() =>
        corrupt.authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2),
      ),
    ).toBe('actor_ledger_corrupt');
  });

  it('converges an interrupted authenticated pending update to its new monotonic head', () => {
    const first = makeAuthority();
    const markerPath = `${first.nonceLedgerFile}.initialized`;
    const anchorPath = authorityAnchorPath(first.nonceLedgerFile);
    const ledger = JSON.parse(fs.readFileSync(first.nonceLedgerFile, 'utf8')) as {
      ledgerId: string;
      nonces: Record<string, unknown>;
      minimumGenerations: Record<string, number>;
    };
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      committedHead: number;
      pendingLedgerHead: number | null;
      pendingLedgerHash: string | null;
    };
    const anchor = JSON.parse(fs.readFileSync(anchorPath, 'utf8')) as {
      committedHead: number;
      ledgerHash: string;
    };
    ledger.minimumGenerations['goal-1\u0000administrator\u0000administrator-1'] = 3;
    const nextContents = Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    const nextHash = createHash('sha256').update(nextContents).digest('hex');
    const nextHead = marker.committedHead + 1;
    fs.writeFileSync(
      markerPath,
      `${JSON.stringify({
        ...marker,
        pendingLedgerHead: nextHead,
        pendingLedgerHash: nextHash,
      }, null, 2)}\n`,
      'utf8',
    );
    fs.writeFileSync(first.nonceLedgerFile, nextContents);

    makeAuthority(first.nonceLedgerFile);
    expect(JSON.parse(fs.readFileSync(anchorPath, 'utf8'))).toMatchObject({
      committedHead: nextHead,
      ledgerHash: nextHash,
    });
    expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({
      committedHead: nextHead,
      ledgerHash: nextHash,
      pendingLedgerHead: null,
      pendingLedgerHash: null,
    });
    expect(anchor.committedHead).toBe(nextHead - 1);
  });

  it('reclaims an expired lock whose live PID has a mismatched process identity', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-lock-reuse-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const staleOwnerPath = writeLockOwner(lockPath, 'c'.repeat(32), '0'.repeat(64));
    let entered = false;

    withFencedFileLock(
      lockPath,
      {
        now: () => NOW,
        recoverySafe: () => true,
        busyError: (message) => new Error(message),
        unsafeRecoveryError: (message) => new Error(message),
      },
      () => {
        entered = true;
      },
    );

    expect(entered).toBe(true);
    fs.rmSync(staleOwnerPath, { force: true });
  });

  it('does not steal an expired lock from a matching live process owner', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-lock-live-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const liveOwnerPath = writeLockOwner(lockPath, 'd'.repeat(32), currentProcessIdentity());

    expect(() =>
      withFencedFileLock(
        lockPath,
        {
          now: () => NOW,
          recoverySafe: () => true,
          busyError: (message) => new ActorContextError('actor_ledger_busy', message),
          unsafeRecoveryError: (message) => new ActorContextError('actor_ledger_busy', message),
        },
        () => undefined,
      ),
    ).toThrow(expect.objectContaining({ code: 'actor_ledger_busy' }));
    fs.rmSync(lockPath, { force: true });
    fs.rmSync(liveOwnerPath, { force: true });
  });
  it('isolates descriptor brokers from cwd and PYTHONPATH shadow modules', () => {
    const shadowDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-python-shadow-'));
    const markerPath = path.join(shadowDirectory, 'loaded');
    for (const moduleName of ['json.py', 'os.py']) {
      fs.writeFileSync(
        path.join(shadowDirectory, moduleName),
        `open(${JSON.stringify(markerPath)}, "w").write(${JSON.stringify(moduleName)})\nraise RuntimeError("shadow module loaded")\n`,
        'utf8',
      );
    }
    const previousCwd = process.cwd();
    const previousPythonPath = process.env.PYTHONPATH;
    process.chdir(shadowDirectory);
    process.env.PYTHONPATH = shadowDirectory;
    try {
      const { authority } = makeAuthority();
      authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2);
      expect(fs.existsSync(markerPath)).toBe(false);
    } finally {
      process.chdir(previousCwd);
      if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = previousPythonPath;
    }
  });

  it('preserves an action failure with post-action ownership and owner cleanup failures', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-post-action-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const thiefToken = 'e'.repeat(32);
    const thiefOwnerPath = `${lockPath}.owner.${thiefToken}`;
    const primary = new Error('action failed');
    const cleanup = new Error('owner cleanup failed');
    const originalUnlink = fs.unlinkSync.bind(fs);
    let armed = false;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (
        armed
        && String(target).startsWith(`${lockPath}.owner.`)
        && path.resolve(String(target)) !== path.resolve(thiefOwnerPath)
      ) {
        throw cleanup;
      }
      return originalUnlink(target);
    });
    try {
      expect(() => withFencedFileLock(
        lockPath,
        {
          now: () => NOW,
          recoverySafe: () => true,
          busyError: (message) => new ActorContextError('actor_ledger_busy', message),
          unsafeRecoveryError: (message) => new ActorContextError('actor_ledger_busy', message),
        },
        () => {
          originalUnlink(lockPath);
          fs.writeFileSync(
            thiefOwnerPath,
            `${JSON.stringify({
              schemaVersion: 1,
              kind: 'fenced_file_lock_owner',
              pid: process.pid,
              processIdentity: currentProcessIdentity(),
              token: thiefToken,
              acquiredAt: NOW.toISOString(),
              leaseExpiresAt: null,
            }, null, 2)}\n`,
            'utf8',
          );
          fs.linkSync(thiefOwnerPath, lockPath);
          armed = true;
          throw primary;
        },
      )).toThrow(expect.objectContaining({
        cause: primary,
        errors: expect.arrayContaining([
          primary,
          expect.objectContaining({ code: 'actor_ledger_busy' }),
          cleanup,
        ]),
      }));
    } finally {
      unlinkSpy.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('attempts both fenced-lock unlinks and preserves both failures with the action error', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-unlink-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const primary = new Error('action failed');
    const lockCleanup = new Error('lock unlink failed');
    const ownerCleanup = new Error('owner unlink failed');
    const originalUnlink = fs.unlinkSync.bind(fs);
    let armed = false;
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      if (armed && path.resolve(String(target)) === path.resolve(lockPath)) throw lockCleanup;
      if (armed && String(target).startsWith(`${lockPath}.owner.`)) throw ownerCleanup;
      return originalUnlink(target);
    });
    try {
      expect(() => withFencedFileLock(
        lockPath,
        {
          now: () => NOW,
          recoverySafe: () => true,
          busyError: (message) => new Error(message),
          unsafeRecoveryError: (message) => new Error(message),
        },
        () => {
          armed = true;
          throw primary;
        },
      )).toThrow(expect.objectContaining({
        cause: primary,
        errors: expect.arrayContaining([primary, lockCleanup, ownerCleanup]),
      }));
    } finally {
      unlinkSpy.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  it('preserves a ledger update failure when closing its descriptor also fails', () => {
    const { authority, nonceLedgerFile } = makeAuthority();
    const primary = new Error('ledger update failed');
    const cleanup = new Error('ledger descriptor close failed');
    const originalWrite = fs.writeSync;
    const originalClose = fs.closeSync.bind(fs);
    let failedDescriptor: number | undefined;
    let primaryThrown = false;
    const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementation(((...args: unknown[]) => {
      if (!primaryThrown && new Error().stack?.includes('writeIsolatedFile')) {
        primaryThrown = true;
        failedDescriptor = args[0] as number;
        throw primary;
      }
      return Reflect.apply(originalWrite, fs, args);
    }) as typeof fs.writeSync);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (primaryThrown && descriptor === failedDescriptor) {
        primaryThrown = false;
        throw cleanup;
      }
      return originalClose(descriptor);
    });
    try {
      const observed = captureFailure(() =>
        authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2),
      );
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual([primary, cleanup]);
    } finally {
      writeSpy.mockRestore();
      closeSpy.mockRestore();
      if (failedDescriptor !== undefined) originalClose(failedDescriptor);
      fs.rmSync(path.dirname(nonceLedgerFile), { recursive: true, force: true });
      fs.rmSync(authorityAnchorPath(nonceLedgerFile), { force: true });
      fs.rmSync(authorityFloorPath(nonceLedgerFile), { force: true });
    }
  });
  it('completes isolated-file updates across legal short writes', () => {
    const { authority } = makeAuthority();
    const originalWrite = fs.writeSync;
    let shortened = false;
    const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementation(((...args: unknown[]) => {
      if (
        !shortened
        && new Error().stack?.includes('writeIsolatedFile')
        && typeof args[3] === 'number'
        && (args[3] as number) > 1
      ) {
        shortened = true;
        return Reflect.apply(originalWrite, fs, [
          args[0],
          args[1],
          args[2],
          Math.floor((args[3] as number) / 2),
          args[4],
        ]);
      }
      return Reflect.apply(originalWrite, fs, args);
    }) as typeof fs.writeSync);
    try {
      authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2);
      expect(shortened).toBe(true);
      const actor = issuePause(authority, 'operation-after-short-write', 1);
      expect(() => authority.verify(actor, {
        goalId: 'goal-1',
        allowedOperation: 'pause',
        operationId: actor.operationId,
        currentBindingGeneration: 1,
        requestHash: '6'.repeat(64),
      })).toThrow(expect.objectContaining({ code: 'actor_generation_revoked' }));
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('rejects a zero-progress isolated-file write', () => {
    const { authority } = makeAuthority();
    const originalWrite = fs.writeSync;
    let blocked = false;
    const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementation(((...args: unknown[]) => {
      if (!blocked && new Error().stack?.includes('writeIsolatedFile')) {
        blocked = true;
        return 0;
      }
      return Reflect.apply(originalWrite, fs, args);
    }) as typeof fs.writeSync);
    try {
      expect(() =>
        authority.revokeBeforeGeneration('goal-1', 'administrator', 'administrator-1', 2),
      ).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
      expect(blocked).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('attempts every initialization descriptor close and retains failures after a write failure', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-actor-init-cleanup-'));
    const nonceLedgerFile = path.join(directory, 'ledger', 'state', 'nonces.json');
    const primary = new Error('ledger initialization write failed');
    const cleanupFailures = [
      new Error('ledger initialization close failed'),
      new Error('marker initialization close failed'),
      new Error('anchor initialization close failed'),
      new Error('floor initialization close failed'),
    ];
    const originalWrite = fs.writeFileSync;
    const originalClose = fs.closeSync.bind(fs);
    const openInitializationDescriptors: number[] = [];
    let primaryThrown = false;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: unknown[]) => {
      if (
        !primaryThrown
        && typeof args[0] === 'number'
        && new Error().stack?.includes('createLedgerAuthority')
      ) {
        primaryThrown = true;
        throw primary;
      }
      return Reflect.apply(originalWrite, fs, args);
    }) as typeof fs.writeFileSync);
    const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((descriptor) => {
      if (
        primaryThrown
        && cleanupFailures[openInitializationDescriptors.length] !== undefined
        && new Error().stack?.includes('createLedgerAuthority')
      ) {
        openInitializationDescriptors.push(descriptor);
        throw cleanupFailures[openInitializationDescriptors.length - 1];
      }
      return originalClose(descriptor);
    });
    try {
      const observed = captureFailure(() => makeAuthority(nonceLedgerFile));
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual([primary, ...cleanupFailures]);
      expect(openInitializationDescriptors).toHaveLength(4);
    } finally {
      writeSpy.mockRestore();
      closeSpy.mockRestore();
      for (const descriptor of openInitializationDescriptors) originalClose(descriptor);
      fs.rmSync(directory, { recursive: true, force: true });
      fs.rmSync(authorityAnchorPath(nonceLedgerFile), { force: true });
      fs.rmSync(authorityFloorPath(nonceLedgerFile), { force: true });
    }
  });

  it('preserves the busy error when contender owner cleanup also fails', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-busy-cleanup-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const liveOwnerPath = writeLockOwner(lockPath, 'f'.repeat(32), currentProcessIdentity());
    const primary = new Error('lock is busy');
    const cleanup = new Error('busy contender cleanup failed');
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      const resolved = path.resolve(String(target));
      if (
        resolved !== path.resolve(liveOwnerPath)
        && new RegExp(`^${lockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.owner\\.[0-9a-f]{32}$`).test(resolved)
      ) {
        throw cleanup;
      }
      return originalUnlink(target);
    });
    try {
      const observed = captureFailure(() =>
        withFencedFileLock(
          lockPath,
          {
            now: () => NOW,
            recoverySafe: () => true,
            busyError: () => primary,
            unsafeRecoveryError: (message) => new Error(message),
          },
          () => undefined,
        ),
      );
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual([primary, cleanup]);
    } finally {
      unlinkSpy.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves unsafe recovery failure when contender owner cleanup also fails', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-unsafe-cleanup-'));
    const lockPath = path.join(directory, 'ledger.lock');
    const staleOwnerPath = writeLockOwner(lockPath, '1'.repeat(32), '0'.repeat(64));
    const primary = new Error('lock recovery is unsafe');
    const cleanup = new Error('unsafe contender cleanup failed');
    const originalUnlink = fs.unlinkSync.bind(fs);
    const unlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target) => {
      const resolved = path.resolve(String(target));
      if (
        resolved !== path.resolve(staleOwnerPath)
        && new RegExp(`^${lockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.owner\\.[0-9a-f]{32}$`).test(resolved)
      ) {
        throw cleanup;
      }
      return originalUnlink(target);
    });
    try {
      const observed = captureFailure(() =>
        withFencedFileLock(
          lockPath,
          {
            now: () => NOW,
            recoverySafe: () => false,
            busyError: (message) => new Error(message),
            unsafeRecoveryError: () => primary,
          },
          () => undefined,
        ),
      );
      expect(observed).toBeInstanceOf(AggregateError);
      expect((observed as AggregateError).cause).toBe(primary);
      expect((observed as AggregateError).errors).toEqual([primary, cleanup]);
    } finally {
      unlinkSpy.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
  it('retains an asynchronous fenced lock until the action settles', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-lock-async-'));
    const lockPath = path.join(directory, 'ledger.lock');
    let resolveAction: (() => void) | undefined;
    const actionSettled = new Promise<void>((resolve) => {
      resolveAction = resolve;
    });
    const options = {
      now: () => new Date(),
      leaseMs: 30_000,
      recoverySafe: () => true,
      busyError: (message: string) => new ActorContextError('actor_ledger_busy', message),
      unsafeRecoveryError: (message: string) => new ActorContextError('actor_ledger_busy', message),
    };
    try {
      const first = withFencedFileLock(lockPath, options, async () => {
        await actionSettled;
        return 'settled';
      });
      expect(() =>
        withFencedFileLock(lockPath, options, () => 'contender'),
      ).toThrow(expect.objectContaining({ code: 'actor_ledger_busy' }));

      resolveAction?.();
      await expect(first).resolves.toBe('settled');
      expect(withFencedFileLock(lockPath, options, () => 'successor')).toBe('successor');
    } finally {
      resolveAction?.();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('authorize_cleanup capability policy', () => {
  it('allows only the current signed Coordinator', () => {
    const authority = makeCapabilityAuthority();
    const context = issueCleanup(authority, 'coordinator');

    expect(authority.verify(context, {
      goalId: 'goal-1',
      allowedOperation: 'authorize_cleanup',
      operationId: context.operationId,
      currentBindingGeneration: 1,
      expectedPrincipalId: 'coordinator-1',
      requestHash: '1'.repeat(64),
    }).context).toEqual(context);
  });
  it.each(['authorize_cleanup', 'complete_cleanup'] as const)(
    'requires the exact current principal before consuming a %s capability',
    (allowedOperation) => {
      const authority = makeCapabilityAuthority();
      const context = authority.issue({
        issuer: 'control-service',
        actorKind: 'coordinator',
        principalId: 'coordinator-1',
        bindingGeneration: 1,
        goalId: 'goal-1',
        allowedOperation,
        operationId: `cleanup-required-principal-${allowedOperation}`,
        ttlMs: 60_000,
      });
      const omittedPrincipalScope = {
        goalId: 'goal-1',
        allowedOperation,
        operationId: context.operationId,
        currentBindingGeneration: 1,
        requestHash: '7'.repeat(64),
      } as unknown as Parameters<ActorContextAuthority['verify']>[1];

      expect(() => authority.verify(context, omittedPrincipalScope)).toThrow(
        expect.objectContaining({ code: 'actor_scope_mismatch' }),
      );
      expect(authority.verify(context, {
        ...omittedPrincipalScope,
        expectedPrincipalId: 'coordinator-1',
      } as Parameters<ActorContextAuthority['verify']>[1]).replayed).toBe(false);
    },
  );

  it.each(['administrator', 'runtime', 'adapter', 'supervisor'] as const)(
    'denies %s cleanup authority',
    (actorKind) => {
      const authority = makeCapabilityAuthority();
      expect(() => issueCleanup(authority, actorKind)).toThrow(
        expect.objectContaining({ code: 'actor_capability_denied' }),
      );
    },
  );

  it.each([0, 2])('denies Coordinator generation %i when generation 1 is current', (generation) => {
    const authority = makeCapabilityAuthority();
    const context = issueCleanup(authority, 'coordinator', 'coordinator-1', generation);

    expect(() => authority.verify(context, {
      goalId: 'goal-1',
      allowedOperation: 'authorize_cleanup',
      operationId: context.operationId,
      currentBindingGeneration: 1,
      expectedPrincipalId: 'coordinator-1',
      requestHash: '2'.repeat(64),
    })).toThrow(expect.objectContaining({ code: 'actor_generation_revoked' }));
  });

  it('denies a signed but non-current Coordinator principal', () => {
    const authority = makeCapabilityAuthority();
    const context = issueCleanup(authority, 'coordinator', 'coordinator-replaced');

    expect(() => authority.verify(context, {
      goalId: 'goal-1',
      allowedOperation: 'authorize_cleanup',
      operationId: context.operationId,
      currentBindingGeneration: 1,
      expectedPrincipalId: 'coordinator-1',
      requestHash: '3'.repeat(64),
    })).toThrow(expect.objectContaining({ code: 'actor_scope_mismatch' }));
  });

  it('does not accept request-body identity claims in place of signed identity', () => {
    const authority = makeCapabilityAuthority();
    const signedForAnotherPrincipal = issueCleanup(
      authority,
      'coordinator',
      'coordinator-replaced',
    );
    const bodyClaim = {
      ...signedForAnotherPrincipal,
      principalId: 'coordinator-1',
    };

    expect(() => authority.verify(bodyClaim, {
      goalId: 'goal-1',
      allowedOperation: 'authorize_cleanup',
      operationId: signedForAnotherPrincipal.operationId,
      currentBindingGeneration: 1,
      expectedPrincipalId: 'coordinator-1',
      requestHash: '4'.repeat(64),
    })).toThrow(expect.objectContaining({ code: 'actor_signature_invalid' }));
  });
});
