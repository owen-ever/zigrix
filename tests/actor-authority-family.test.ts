import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { ActorContextAuthority, deriveActorAuthorityFloorFile } from '../src/state/actor-context.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'actor-family-'));
  roots.push(root);
  const ledger = path.join(root, 'ledger', 'state', 'nonces.json');
  const marker = ledger + '.initialized';
  const anchor = path.join(path.dirname(path.dirname(ledger)), '.zigrix-actor-authority-' + createHash('sha256').update(ledger).digest('hex') + '.json');
  const floor = deriveActorAuthorityFloorFile(ledger);
  const options = { nonceLedgerFile: ledger, authorityFloorFile: floor,
    issuers: { trusted: { secret: 'actor-family-secret-at-least-thirty-two-bytes', allowedActorKinds: ['administrator'] as const } },
    now: () => new Date('2026-09-07T00:00:00.000Z'),
  };
  const authority = new ActorContextAuthority(options);
  const issue = () => authority.issue({ issuer: 'trusted', actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1,
    goalId: 'goal', allowedOperation: 'pause', operationId: randomUUID(), ttlMs: 60_000 });
  return { options, authority, issue, files: { ledger, marker, anchor, floor },
    parents: { ledger_parent: path.dirname(ledger), anchor_parent: path.dirname(anchor), floor_parent: path.dirname(floor) } };
}
function modelReusedIdentity(original: fs.BigIntStats, replacement: () => fs.BigIntStats | undefined) {
  let observations = 0;
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const execute = childProcess.execFileSync;
  const reused = (stat: fs.BigIntStats) => {
    const target = replacement();
    if (!target || stat.dev !== target.dev || stat.ino !== target.ino) return stat;
    observations++;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      dev: original.dev, ino: original.ino, birthtimeNs: original.birthtimeNs,
    }) as fs.BigIntStats;
  };
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
    const stat = Reflect.apply(lstat, fs, args) as fs.BigIntStats;
    return typeof stat.ino === 'bigint' ? reused(stat) : stat;
  }) as typeof fs.lstatSync);
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: unknown[]) => {
    const stat = Reflect.apply(fstat, fs, args) as fs.BigIntStats;
    return typeof stat.ino === 'bigint' ? reused(stat) : stat;
  }) as typeof fs.fstatSync);
  vi.spyOn(childProcess, 'execFileSync').mockImplementation(((...args: unknown[]) => {
    const result = Reflect.apply(execute, childProcess, args);
    const argv = args[1] as string[];
    // Darwin traversal returns allocation identities too. Model reuse there,
    // while all generation metadata and content checks use the real files.
    if (args[0] === '/usr/bin/python3' && argv[5] === 'mkdirs' && Buffer.isBuffer(result)) {
      const identity = JSON.parse(result.subarray(8).toString()) as { dev: string; ino: string };
      const target = replacement();
      if (target && identity.dev === String(target.dev) && identity.ino === String(target.ino)) {
        const payload = Buffer.from(JSON.stringify({ dev: String(original.dev), ino: String(original.ino) }));
        const header = Buffer.alloc(8); header.writeBigUInt64BE(BigInt(payload.length));
        return Buffer.concat([header, payload]);
      }
    }
    return result;
  }) as typeof childProcess.execFileSync);
  syncBuiltinESMExports();
  return () => observations;
}
function replaceDirectory(directory: string) {
  const displaced = directory + '-displaced';
  fs.renameSync(directory, displaced);
  fs.mkdirSync(directory);
  for (const name of fs.readdirSync(displaced)) fs.renameSync(path.join(displaced, name), path.join(directory, name));
  fs.rmdirSync(displaced);
}

it.each(['ledger', 'marker', 'anchor', 'floor', 'ledger_parent', 'anchor_parent', 'floor_parent'] as const)(
  'rejects identical-byte %s replacement with reused inode and birth time on live use and restart', member => {
    const { files, parents, authority, options, issue } = fixture();
    const actor = issue();
    const scope = { goalId: 'goal', operationId: actor.operationId, allowedOperation: 'pause' as const,
      currentBindingGeneration: 1, requestHash: '0'.repeat(64), allowOperationReplay: true };
    expect(authority.verify(actor, scope).replayed).toBe(false);
    const target = { ...files, ...parents }[member];
    const original = fs.lstatSync(target, { bigint: true });
    const bytes = Object.fromEntries(Object.entries(files).map(([name, file]) => [name, fs.readFileSync(file)]));
    if (member in parents) replaceDirectory(target);
    else { fs.unlinkSync(target); fs.writeFileSync(target, bytes[member]); }
    const replacement = fs.lstatSync(target, { bigint: true });
    const observations = modelReusedIdentity(original, () => replacement);
    expect(() => new ActorContextAuthority(options)).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(() => authority.verify(actor, scope)).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(observations()).toBeGreaterThan(0);
    for (const [name, file] of Object.entries(files)) expect(fs.readFileSync(file)).toEqual(bytes[name]);
  },
);

it.each(['ledger', 'marker', 'anchor', 'floor'] as const)(
  'rejects reused %s identity at the write-open boundary without writing the replacement', member => {
    const { files, authority } = fixture();
    const target = files[member];
    const original = fs.lstatSync(target, { bigint: true });
    const lstat = fs.lstatSync;
    const open = fs.openSync;
    let replacement: fs.BigIntStats | undefined;
    let replacementBytes: Buffer | undefined;
    modelReusedIdentity(original, () => replacement);
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: unknown[]) => {
      if (replacement === undefined && String(args[0]) === target && typeof args[1] === 'number'
        && (args[1] & fs.constants.O_WRONLY) !== 0) {
        replacementBytes = fs.readFileSync(target);
        fs.unlinkSync(target);
        // Use the unwrapped open while constructing the replacement.
        const descriptor = open(target, 'wx', 0o600);
        try { fs.writeFileSync(descriptor, replacementBytes); }
        finally { fs.closeSync(descriptor); }
        replacement = lstat(target, { bigint: true });
      }
      return Reflect.apply(open, fs, args);
    }) as typeof fs.openSync);
    expect(() => authority.revokeBeforeGeneration('goal', 'administrator', 'admin', 2))
      .toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(replacement).toBeDefined();
    expect(fs.readFileSync(target)).toEqual(replacementBytes);
  },
);

function changeGeneration(target: string): void {
  const descriptor = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    childProcess.execFileSync('/usr/bin/python3', ['-I', '-c', String.raw`
import os,sys
key=b"user.zigrix.actor-generation-v1"
if sys.platform=="darwin":
 import ctypes
 libc=ctypes.CDLL("/usr/lib/libSystem.B.dylib",use_errno=True)
 libc.fgetxattr.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.c_uint32,ctypes.c_int]
 libc.fgetxattr.restype=ctypes.c_ssize_t
 libc.fsetxattr.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_void_p,ctypes.c_size_t,ctypes.c_uint32,ctypes.c_int]
 value=ctypes.create_string_buffer(32)
 if libc.fgetxattr(3,key,value,32,0,0)!=32: raise RuntimeError("generation read failed")
 changed=bytearray(value.raw); changed[0]^=1
 if libc.fsetxattr(3,key,bytes(changed),32,0,0)!=0: raise RuntimeError("generation write failed")
else:
 changed=bytearray(os.getxattr(3,key)); changed[0]^=1
 os.setxattr(3,key,bytes(changed))
os.fsync(3)
`], { env: { LANG: 'C', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe', descriptor] });
  } finally { fs.closeSync(descriptor); }
}

it.each(['ledger', 'marker', 'anchor', 'floor', 'ledger_parent', 'anchor_parent', 'floor_parent'] as const)(
  'rejects %s generation tampering after an in-place write', member => {
    const { files, parents, authority, options } = fixture();
    const target = { ...files, ...parents }[member];
    const writer = member === 'ledger_parent' ? 'marker' : member === 'anchor_parent' ? 'anchor'
      : member === 'floor_parent' ? 'floor' : member;
    const expected = fs.lstatSync(files[writer], { bigint: true });
    const write = fs.writeSync;
    let tampered = false;
    vi.spyOn(fs, 'writeSync').mockImplementation(((...args: unknown[]) => {
      const result = Reflect.apply(write, fs, args);
      const stat = fs.fstatSync(args[0] as number, { bigint: true });
      if (!tampered && stat.dev === expected.dev && stat.ino === expected.ino) {
        tampered = true;
        changeGeneration(target);
      }
      return result;
    }) as typeof fs.writeSync);
    expect(() => authority.revokeBeforeGeneration('goal', 'administrator', 'admin', 2))
      .toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(tampered).toBe(true);
    expect(() => new ActorContextAuthority(options)).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
  },
);

it.each([
  ['marker', 'ledgerIdentity'], ['marker', 'markerIdentity'], ['marker', 'parentIdentity'],
  ['anchor', 'anchorIdentity'], ['anchor', 'anchorParentIdentity'],
] as const)('fails closed on missing, malformed or substituted %s.%s generation evidence', (file, field) => {
  const { files, options } = fixture();
  const record = JSON.parse(fs.readFileSync(files[file], 'utf8')) as Record<string, { generation?: string }>;
  const generation = record[field].generation!;
  const foreign = (generation[0] === '0' ? '1' : '0') + generation.slice(1);
  for (const value of [undefined, 'invalid', foreign]) {
    record[field].generation = value;
    const bytes = `${JSON.stringify(record)}\n`;
    fs.writeFileSync(files[file], bytes);
    expect(() => new ActorContextAuthority(options)).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(fs.readFileSync(files[file], 'utf8')).toBe(bytes);
  }
});

it('retains every generation through in-place updates, restart and exact replay', () => {
  const { files, authority, options, issue } = fixture();
  const identities = () => {
    const marker = JSON.parse(fs.readFileSync(files.marker, 'utf8'));
    const anchor = JSON.parse(fs.readFileSync(files.anchor, 'utf8'));
    const floor = JSON.parse(fs.readFileSync(files.floor, 'utf8').trim().split('\n')[0]);
    return [marker.ledgerIdentity, marker.markerIdentity, anchor.anchorIdentity,
      floor.floorIdentity, marker.parentIdentity, anchor.anchorParentIdentity, floor.floorParentIdentity];
  };
  const before = identities();
  for (const identity of before) expect(identity?.generation).toMatch(/^[0-9a-f]{64}$/);
  const actor = issue();
  const scope = { goalId: 'goal', operationId: actor.operationId, allowedOperation: 'pause' as const,
    currentBindingGeneration: 1, requestHash: '0'.repeat(64) };
  expect(authority.verify(actor, scope).replayed).toBe(false);
  const restarted = new ActorContextAuthority(options);
  expect(restarted.verify(actor, { ...scope, allowOperationReplay: true }).replayed).toBe(true);
  restarted.revokeBeforeGeneration('goal', 'administrator', 'admin', 2);
  expect(identities()).toEqual(before);
  expect(() => restarted.verify(actor, scope)).toThrow(expect.objectContaining({ code: 'actor_generation_revoked' }));
});
