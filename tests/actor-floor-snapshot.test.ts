import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ActorContextAuthority,
  deriveActorAuthorityFloorFile,
  MAX_ACTOR_LEDGER_BYTES,
} from '../src/state/actor-context.js';

vi.mock('node:child_process', { spy: true });
const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-floor-snapshot-'));
  roots.push(root);
  const nonceLedgerFile = path.join(root, 'ledger', 'state', 'nonces.json');
  const floor = deriveActorAuthorityFloorFile(nonceLedgerFile);
  const options = {
    nonceLedgerFile,
    authorityFloorFile: floor,
    issuers: { trusted: { secret: 'snapshot-secret-at-least-thirty-two-bytes', allowedActorKinds: ['administrator'] as const } },
    now: () => new Date('2026-09-07T00:00:00.000Z'),
  };
  const authority = new ActorContextAuthority(options);
  const issue = () => authority.issue({
    issuer: 'trusted', actorKind: 'administrator', principalId: 'admin', bindingGeneration: 1,
    goalId: 'goal', allowedOperation: 'pause', operationId: 'pause', ttlMs: 60_000,
  });
  return { root, floor, options, authority, issue };
}

function atSnapshot(intercept: (args: string[]) => void, after?: () => void) {
  let calls = 0;
  vi.mocked(execFileSync).mockImplementation(((...args: unknown[]) => {
    const argv = args[1] as string[];
    if (args[0] === '/usr/bin/python3' && argv.includes('snapshot')) {
      calls++;
      args[1] = [...argv];
      intercept(args[1] as string[]);
      const result = Reflect.apply(actual.execFileSync, undefined, args);
      after?.();
      return result;
    }
    return Reflect.apply(actual.execFileSync, undefined, args);
  }) as typeof execFileSync);
  return () => calls;
}

it('uses one descriptor-bound snapshot per read, without caching across operations', () => {
  const { authority, options, issue } = fixture();
  const calls = atSnapshot(() => undefined);
  const actor = issue();
  expect(calls()).toBe(1);
  const scope = { goalId: 'goal', operationId: 'pause', allowedOperation: 'pause' as const,
    currentBindingGeneration: 1, requestHash: '0'.repeat(64) };
  expect(authority.verify(actor, scope).replayed).toBe(false);
  expect(calls()).toBe(4); // signature, nonce read, transaction recheck
  const restarted = new ActorContextAuthority(options);
  expect(calls()).toBe(5);
  expect(restarted.verify(actor, { ...scope, allowOperationReplay: true }).replayed).toBe(true);
  expect(calls()).toBe(7);
});

it.each(['bytes', 'oversized'] as const)(
  'rejects %s changed between the Node read and the descriptor snapshot', (mutation) => {
    const { floor, issue } = fixture();
    const calls = atSnapshot(() => {
      if (mutation === 'bytes') fs.appendFileSync(floor, '\n');
      else {
        const descriptor = fs.openSync(floor, 'r+');
        try { fs.ftruncateSync(descriptor, MAX_ACTOR_LEDGER_BYTES + 1); }
        finally { fs.closeSync(descriptor); }
      }
    });
    expect(issue).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(calls()).toBe(1);
  },
);

it.each(['file', 'parent'] as const)(
  'rejects %s replacement at the end of the descriptor snapshot', (target) => {
    const { floor, issue } = fixture();
    const contents = fs.readFileSync(floor);
    const calls = atSnapshot(() => undefined, () => {
      if (target === 'file') {
        fs.unlinkSync(floor);
        fs.writeFileSync(floor, contents);
      } else {
        const parent = path.dirname(floor);
        fs.renameSync(parent, parent + '-displaced');
        fs.mkdirSync(parent);
        fs.renameSync(path.join(parent + '-displaced', path.basename(floor)), floor);
      }
    });
    expect(issue).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
    expect(calls()).toBe(1);
    expect(fs.readFileSync(floor)).toEqual(contents);
  },
);

it.each([3, 4])('rejects descriptor %i generation tampering inside the snapshot read', (fd) => {
  const { floor, issue } = fixture();
  const contents = fs.readFileSync(floor);
  const calls = atSnapshot((args) => {
    // Insert a deterministic fault after a real pread, before the broker's
    // closing checks. The real descriptors, xattrs, hash and checks still run.
    const fault = process.platform === 'darwin'
      ? `check(libc.fsetxattr(${fd},key,b"x"*32,32,0,0))`
      : `os.setxattr(${fd},key,b"x"*32)`;
    const script = args.indexOf('-c') + 1;
    expect(args[script]).toContain('digest.update(chunk)');
    args[script] = args[script].replace('digest.update(chunk)', `digest.update(chunk); ${fault}`);
  });
  expect(issue).toThrow(expect.objectContaining({ code: 'actor_ledger_corrupt' }));
  expect(calls()).toBe(1);
  expect(fs.readFileSync(floor)).toEqual(contents);
});

it('preserves a snapshot failure together with parent descriptor cleanup failure', () => {
  const { floor, issue } = fixture();
  const primary = new Error('snapshot failed');
  const cleanup = new Error('parent close failed');
  const close = fs.closeSync.bind(fs);
  let parentDescriptor: number | undefined;
  vi.mocked(execFileSync).mockImplementation(((...args: unknown[]) => {
    if (args[0] === '/usr/bin/python3' && (args[1] as string[]).includes('snapshot')) {
      parentDescriptor = (args[2] as { stdio: number[] }).stdio[4];
      throw primary;
    }
    return Reflect.apply(actual.execFileSync, undefined, args);
  }) as typeof execFileSync);
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    if (fd === parentDescriptor) throw cleanup;
    close(fd);
  });
  try {
    expect(issue).toThrow(expect.objectContaining({ cause: primary, errors: [primary, cleanup] }));
    expect(parentDescriptor).toBeDefined();
    expect(fs.existsSync(floor)).toBe(true);
  } finally {
    vi.restoreAllMocks();
    if (parentDescriptor !== undefined) close(parentDescriptor);
  }
});
