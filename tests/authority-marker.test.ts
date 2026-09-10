import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import type { ZigrixConfig } from '../src/config/schema.js';
import * as authorityExports from '../src/state/authority.js';
import {
  authorityWitnessPath,
  commitCanonicalAuthorityCutover,
  readAuthorityMarker,
  recordCanonicalBusinessMutation,
  rollbackCanonicalAuthority,
  setAuthorityMutationTestHooks,
  withLegacyWriteAuthority,
  type LegacyWriteLease,
} from '../src/state/authority.js';
import { appendLegacyEventV1, loadEvents } from '../src/state/events.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';

function harness(prefix: string): ZigrixPaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const paths = resolvePaths(buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig);
  ensureBaseState(paths);
  return paths;
}

function cutover(paths: ZigrixPaths, overrides: Partial<Parameters<typeof commitCanonicalAuthorityCutover>[1]> = {}) {
  return commitCanonicalAuthorityCutover(paths, {
    expectedAuthorityGeneration: 0,
    expectedEpoch: null,
    expectedBusinessMutationGeneration: 0,
    epoch: 'epoch-1',
    sourceGeneration: 'a'.repeat(64),
    committedGeneration: 'b'.repeat(64),
    manifestPath: 'snapshots/migration-epoch-1/manifest.json',
    manifestHash: 'c'.repeat(64),
    cutoverAt: '2026-07-13T00:01:00.000Z',
    ...overrides,
  });
}

function expectQuarantined(paths: ZigrixPaths): void {
  const state = readAuthorityMarker(paths);
  expect(state.state).toBe('corrupt_canonical');
  if (state.state === 'corrupt_canonical') {
    expect(fs.statSync(state.quarantinePath).isFile()).toBe(true);
  }
  expect(() => appendLegacyEventV1(paths.eventsFile, { event: 'must_not_append' })).toThrow(
    /^corrupt_canonical:/,
  );
}

describe('authority marker transition boundary', () => {
  it('rejects a full-key legacy marker unless it is an exact rolled-back canonical marker', () => {
    const paths = harness('zigrix-authority-partial-legacy-');
    fs.writeFileSync(paths.authorityMarkerFile, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'authority_marker',
      authority: 'legacy',
      authorityGeneration: 1,
      epoch: null,
      sourceGeneration: null,
      committedGeneration: null,
      manifestPath: null,
      manifestHash: null,
      businessMutationGeneration: 0,
      cutoverAt: null,
      rolledBackAt: null,
    }, null, 2)}\n`, 'utf8');

    expectQuarantined(paths);
  });

  it('fails closed when a canonical marker is deleted but its durable witness remains', () => {
    const paths = harness('zigrix-authority-marker-deleted-');
    cutover(paths);
    expect(fs.statSync(authorityWitnessPath(paths)).isFile()).toBe(true);

    fs.unlinkSync(paths.authorityMarkerFile);

    expectQuarantined(paths);
    expect(() => appendLegacyEventV1(paths.eventsFile, { event: 'must_not_fallback' })).toThrow(
      /^corrupt_canonical:/,
    );
  });

  it('rejects malformed or tampered authority witnesses', () => {
    const paths = harness('zigrix-authority-witness-tamper-');
    cutover(paths);
    const witnessPath = authorityWitnessPath(paths);
    const witness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as Record<string, unknown>;
    witness.markerHash = 'd'.repeat(64);
    fs.writeFileSync(witnessPath, `${JSON.stringify(witness, null, 2)}\n`, 'utf8');

    expectQuarantined(paths);
  });

  it.each([
    ['shape', (witness: Record<string, unknown>) => { delete witness.kind; }],
    ['identity', (witness: Record<string, unknown>) => { witness.markerIdentity = 'e'.repeat(64); }],
  ] as const)('rejects an authority witness with malformed %s', (_name, mutate) => {
    const paths = harness(`zigrix-authority-witness-${_name}-`);
    cutover(paths);
    const witnessPath = authorityWitnessPath(paths);
    const witness = JSON.parse(fs.readFileSync(witnessPath, 'utf8')) as Record<string, unknown>;
    mutate(witness);
    fs.writeFileSync(witnessPath, `${JSON.stringify(witness, null, 2)}\n`, 'utf8');

    expectQuarantined(paths);
  });

  it('preserves collision-safe evidence when content-addressed quarantine evidence was tampered', () => {
    const paths = harness('zigrix-authority-quarantine-collision-');
    const malformed = '{"schemaVersion":999,"authority":"legacy"}\n';
    fs.writeFileSync(paths.authorityMarkerFile, malformed, 'utf8');
    const first = readAuthorityMarker(paths);
    expect(first.state).toBe('corrupt_canonical');
    if (first.state !== 'corrupt_canonical') throw new Error('expected corrupt authority');
    fs.writeFileSync(first.quarantinePath, 'tampered\n', 'utf8');

    const second = readAuthorityMarker(paths);
    expect(second.state).toBe('corrupt_canonical');
    if (second.state !== 'corrupt_canonical') throw new Error('expected corrupt authority');
    expect(second.quarantinePath).not.toBe(first.quarantinePath);
    expect(fs.readFileSync(first.quarantinePath, 'utf8')).toBe('tampered\n');
    expect(JSON.parse(fs.readFileSync(second.quarantinePath, 'utf8'))).toMatchObject({
      sourcePath: paths.authorityMarkerFile,
      rawBase64: Buffer.from(malformed).toString('base64'),
    });
  });

  it('recovers an interrupted witness-first cutover only through the explicit cutover operation', () => {
    const paths = harness('zigrix-authority-cutover-recovery-');
    setAuthorityMutationTestHooks({ failTarget: path.basename(paths.authorityMarkerFile) });
    try {
      expect(() => cutover(paths)).toThrow(/injected anchored authority rename failure/);
    } finally {
      setAuthorityMutationTestHooks(null);
    }

    expect(fs.existsSync(paths.authorityMarkerFile)).toBe(false);
    expect(fs.existsSync(authorityWitnessPath(paths))).toBe(true);
    expect(readAuthorityMarker(paths)).toMatchObject({
      state: 'corrupt_canonical',
      interruptedMarker: { authority: 'goal-v1', authorityGeneration: 1 },
    });

    cutover(paths);
    expect(readAuthorityMarker(paths)).toMatchObject({
      state: 'canonical',
      marker: { authorityGeneration: 1, businessMutationGeneration: 0 },
    });
  });

  it('treats a dangling marker symlink as corrupt canonical and quarantines evidence', () => {
    const paths = harness('zigrix-authority-dangling-');
    fs.symlinkSync(path.join(paths.baseDir, 'missing-authority-target.json'), paths.authorityMarkerFile);

    expectQuarantined(paths);
    expect(loadEvents(paths.eventsFile)).toEqual([]);
  });

  it('treats a non-regular marker entry as corrupt canonical without opening it', () => {
    const paths = harness('zigrix-authority-nonregular-');
    fs.mkdirSync(paths.authorityMarkerFile);

    expectQuarantined(paths);
    expect(loadEvents(paths.eventsFile)).toEqual([]);
  });

  it('holds the migration epoch lock across the event authority check and append', () => {
    const paths = harness('zigrix-authority-event-fence-');
    const originalOpen = fs.openSync;
    let attempted = false;
    let transitionError = '';
    const open = vi.spyOn(fs, 'openSync').mockImplementation(((filePath, flags, mode) => {
      if (!attempted && path.resolve(String(filePath)) === path.resolve(paths.eventsFile)) {
        attempted = true;
        try {
          cutover(paths);
        } catch (error) {
          transitionError = error instanceof Error ? error.message : String(error);
        }
      }
      return originalOpen(filePath, flags, mode);
    }) as typeof fs.openSync);

    try {
      appendLegacyEventV1(paths.eventsFile, { event: 'fenced_append' });
    } finally {
      open.mockRestore();
    }

    expect(attempted).toBe(true);
    expect(transitionError).toMatch(/migration epoch lock is already held/);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    expect(loadEvents(paths.eventsFile)).toMatchObject([{ event: 'fenced_append' }]);

    cutover(paths);
    expect(readAuthorityMarker(paths).state).toBe('canonical');
    expect(() => appendLegacyEventV1(paths.eventsFile, { event: 'after_cutover' })).toThrow(
      /^legacy_write_rejected:/,
    );
  });

  it('reuses only an active lease for the exact legacy authority lock scope', () => {
    const paths = harness('zigrix-authority-lease-');
    const otherPaths = harness('zigrix-authority-other-');
    let staleLease: LegacyWriteLease | undefined;

    withLegacyWriteAuthority(paths, (lease) => {
      staleLease = lease;
      appendLegacyEventV1(paths.eventsFile, { event: 'leased_append' }, lease);

      expect(() => appendLegacyEventV1(
        otherPaths.eventsFile,
        { event: 'cross_root_append' },
        lease,
      )).toThrow(/^legacy_write_rejected: .*does not match/);
      expect(() => appendLegacyEventV1(
        paths.eventsFile,
        { event: 'forged_lease_append' },
        {} as LegacyWriteLease,
      )).toThrow(/^legacy_write_rejected: .*inactive/);
    });

    expect(staleLease).toBeDefined();
    expect(() => appendLegacyEventV1(
      paths.eventsFile,
      { event: 'stale_lease_append' },
      staleLease,
    )).toThrow(/^legacy_write_rejected: .*inactive/);
    expect(loadEvents(paths.eventsFile)).toMatchObject([{ event: 'leased_append' }]);
    expect(loadEvents(otherPaths.eventsFile)).toEqual([]);
  });

  it('does not export an unlocked raw authority marker writer', () => {
    expect(authorityExports).not.toHaveProperty('writeAuthorityMarker');
    expect(authorityExports).not.toHaveProperty('assertLegacyWriteAuthority');
  });

  it('commits the marker last and rejects stale cutover generations', () => {
    const paths = harness('zigrix-authority-marker-last-');
    const canonicalRecord = path.join(paths.goalsDir, 'prepared.json');
    const marker = cutover(paths, {
      prepareCanonicalState: () => {
        expect(readAuthorityMarker(paths).state).toBe('legacy');
        fs.writeFileSync(canonicalRecord, '{}\n', 'utf8');
        expect(fs.existsSync(paths.authorityMarkerFile)).toBe(false);
      },
    });

    expect(fs.existsSync(canonicalRecord)).toBe(true);
    expect(marker.authorityGeneration).toBe(1);
    expect(readAuthorityMarker(paths)).toMatchObject({ state: 'canonical', marker: { epoch: 'epoch-1' } });
    expect(() => cutover(paths)).toThrow(/legacy authority required for cutover/);
  });

  it('requires exact rollback generation and rejects rollback after a business mutation', () => {
    const stalePaths = harness('zigrix-authority-rollback-stale-');
    cutover(stalePaths);
    expect(() => rollbackCanonicalAuthority(stalePaths, {
      expectedAuthorityGeneration: 2,
      expectedEpoch: 'epoch-1',
      expectedBusinessMutationGeneration: 0,
      rolledBackAt: '2026-07-13T00:02:00.000Z',
    })).toThrow(/rollback epoch or authority generation conflict/);
    expect(readAuthorityMarker(stalePaths).state).toBe('canonical');

    const mutatedPaths = harness('zigrix-authority-rollback-mutated-');
    cutover(mutatedPaths);
    recordCanonicalBusinessMutation(mutatedPaths, 1);
    expect(() => rollbackCanonicalAuthority(mutatedPaths, {
      expectedAuthorityGeneration: 2,
      expectedEpoch: 'epoch-1',
      expectedBusinessMutationGeneration: 0,
      rolledBackAt: '2026-07-13T00:02:00.000Z',
    })).toThrow(/rollback_boundary_passed/);
    expect(readAuthorityMarker(mutatedPaths)).toMatchObject({
      state: 'canonical',
      marker: { authorityGeneration: 2, businessMutationGeneration: 1 },
    });
  });

  it('keeps canonical authority when bounded rollback eligibility validation fails', () => {
    const paths = harness('zigrix-authority-rollback-eligibility-');
    cutover(paths);

    expect(() => rollbackCanonicalAuthority(paths, {
      expectedAuthorityGeneration: 1,
      expectedEpoch: 'epoch-1',
      expectedBusinessMutationGeneration: 0,
      rolledBackAt: '2026-07-13T00:02:00.000Z',
      validateEligibility: () => {
        throw new Error('canonical business state changed');
      },
    })).toThrow(/canonical business state changed/);
    expect(readAuthorityMarker(paths).state).toBe('canonical');
  });
  it('rejects intermediate symlinks for marker, witness, lock, and quarantine mutations', () => {
    const markerPaths = harness('zigrix-authority-intermediate-marker-');
    const markerExternal = path.join(path.dirname(markerPaths.baseDir), 'marker-external');
    const markerParent = path.join(markerPaths.baseDir, 'nested-authority');
    fs.mkdirSync(markerExternal);
    fs.symlinkSync(markerExternal, markerParent);
    const linkedMarkerPaths = {
      ...markerPaths,
      authorityMarkerFile: path.join(markerParent, 'authority.json'),
    };
    expect(() => cutover(linkedMarkerPaths)).toThrow(/unsupported symlink/);
    expect(fs.readdirSync(markerExternal)).toEqual([]);

    const lockPaths = harness('zigrix-authority-intermediate-lock-');
    const lockExternal = path.join(path.dirname(lockPaths.baseDir), 'lock-external');
    const lockParent = path.join(lockPaths.baseDir, 'nested-locks');
    fs.mkdirSync(lockExternal);
    fs.symlinkSync(lockExternal, lockParent);
    expect(() => withLegacyWriteAuthority({
      ...lockPaths,
      locksDir: path.join(lockParent, 'locks'),
    }, () => undefined)).toThrow(/symlink/);
    expect(fs.readdirSync(lockExternal)).toEqual([]);

    const quarantinePaths = harness('zigrix-authority-intermediate-quarantine-');
    const quarantineExternal = path.join(path.dirname(quarantinePaths.baseDir), 'quarantine-external');
    const quarantineParent = path.join(quarantinePaths.baseDir, 'nested-quarantine');
    fs.mkdirSync(quarantineExternal);
    fs.symlinkSync(quarantineExternal, quarantineParent);
    fs.writeFileSync(quarantinePaths.authorityMarkerFile, '{"schemaVersion":999}\n');
    expect(() => readAuthorityMarker({
      ...quarantinePaths,
      quarantineDir: path.join(quarantineParent, 'evidence'),
    })).toThrow(/symlink/);
    expect(fs.readdirSync(quarantineExternal)).toEqual([]);
  });
  it('anchors marker mutation to the verified parent when that parent is replaced in flight', () => {
    const paths = harness('zigrix-authority-parent-replacement-');
    const originalParent = paths.baseDir;
    const movedParent = `${originalParent}-moved`;
    const external = `${originalParent}-external`;
    fs.mkdirSync(external);
    let replaced = false;
    setAuthorityMutationTestHooks({
      beforeSpawn({ target }) {
        if (replaced || target !== path.basename(paths.authorityMarkerFile)) return;
        replaced = true;
        fs.renameSync(originalParent, movedParent);
        fs.symlinkSync(external, originalParent);
      },
    });
    try {
      expect(() => cutover(paths)).toThrow(/symlink|cwd identity mismatch|anchored authority/);
    } finally {
      setAuthorityMutationTestHooks(null);
      if (fs.lstatSync(originalParent).isSymbolicLink()) fs.unlinkSync(originalParent);
      fs.renameSync(movedParent, originalParent);
      fs.rmSync(path.join(paths.locksDir, 'migration-epoch.lock'), { recursive: true, force: true });
    }
    expect(replaced).toBe(true);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(fs.existsSync(paths.authorityMarkerFile)).toBe(false);
  });
  it.each(['witness', 'lock', 'quarantine'] as const)(
    'anchors %s mutation when its verified parent is replaced in flight',
    (surface) => {
      const paths = harness(`zigrix-authority-parent-replacement-${surface}-`);
      const originalParent = surface === 'lock'
        ? paths.locksDir
        : surface === 'quarantine'
          ? paths.quarantineDir
          : paths.baseDir;
      const movedParent = `${originalParent}-moved`;
      const external = `${originalParent}-external`;
      fs.mkdirSync(external);
      const targetMatches = (target: string): boolean =>
        surface === 'witness'
          ? target === path.basename(authorityWitnessPath(paths))
          : surface === 'lock'
            ? target === 'migration-epoch.lock'
            : target.startsWith('authority-corrupt-');
      let replaced = false;
      setAuthorityMutationTestHooks({
        beforeSpawn({ target }) {
          if (replaced || !targetMatches(target)) return;
          replaced = true;
          fs.renameSync(originalParent, movedParent);
          fs.symlinkSync(external, originalParent);
        },
      });
      try {
        if (surface === 'quarantine') {
          fs.writeFileSync(paths.authorityMarkerFile, '{"schemaVersion":999}\n');
          expect(() => readAuthorityMarker(paths)).toThrow(/symlink|cwd identity mismatch|anchored authority/);
        } else if (surface === 'lock') {
          expect(() => withLegacyWriteAuthority(paths, () => undefined))
            .toThrow(/symlink|cwd identity mismatch|anchored authority/);
        } else {
          expect(() => cutover(paths)).toThrow(/symlink|cwd identity mismatch|anchored authority/);
        }
      } finally {
        setAuthorityMutationTestHooks(null);
        if (fs.lstatSync(originalParent).isSymbolicLink()) fs.unlinkSync(originalParent);
        fs.renameSync(movedParent, originalParent);
        fs.rmSync(path.join(paths.locksDir, 'migration-epoch.lock'), { recursive: true, force: true });
      }
      expect(replaced).toBe(true);
      expect(fs.readdirSync(external)).toEqual([]);
    },
  );
  it('publishes only owner-complete locks and safely cleans a crash-before-publication temp', () => {
    const paths = harness('zigrix-authority-lock-publication-crash-');
    const lockName = 'migration-epoch.lock';
    setAuthorityMutationTestHooks({ failLockBeforePublication: true });
    try {
      expect(() => withLegacyWriteAuthority(paths, () => undefined))
        .toThrow(/injected crash before lock publication/);
    } finally {
      setAuthorityMutationTestHooks(null);
    }
    expect(fs.existsSync(path.join(paths.locksDir, lockName))).toBe(false);
    const temporaryLocks = fs.readdirSync(paths.locksDir)
      .filter((name) => name.startsWith(`.${lockName}.`) && name.endsWith('.tmp'));
    expect(temporaryLocks).toHaveLength(1);
    expect(fs.existsSync(path.join(paths.locksDir, temporaryLocks[0] as string, 'owner.json'))).toBe(true);

    expect(withLegacyWriteAuthority(paths, () => {
      const owner = JSON.parse(fs.readFileSync(path.join(paths.locksDir, lockName, 'owner.json'), 'utf8')) as {
        pid: number;
        acquiredAt: string;
      };
      expect(owner.pid).toBe(process.pid);
      expect(Number.isFinite(Date.parse(owner.acquiredAt))).toBe(true);
      return 'acquired';
    })).toBe('acquired');
    expect(fs.existsSync(path.join(paths.locksDir, lockName))).toBe(false);
    expect(fs.readdirSync(paths.locksDir).filter((name) => name.startsWith(`.${lockName}.`))).toEqual([]);
  });
});
