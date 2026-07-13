import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  parseOpenClawSupportManifest,
  readOpenClawSupportManifest,
  synchronizeSkills,
  type CleanupEntry,
} from '../src/openclaw/skill-sync.js';

function writeSkill(root: string, name: string, files: Record<string, string>): void {
  const skill = path.join(root, name);
  fs.mkdirSync(skill, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(skill, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function rootKey(root: string): string {
  const bytes = Buffer.from(fs.realpathSync(root));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return createHash('sha256').update(Buffer.concat([length, bytes])).digest('hex');
}

function stateDirectory(skillName: string): string {
  return `skill-${Buffer.from(skillName).toString('base64url')}`;
}
function canonicalTestBase(baseDir: string): string {
  return fs.existsSync(baseDir)
    ? fs.realpathSync(baseDir)
    : path.join(fs.realpathSync(path.dirname(baseDir)), path.basename(baseDir));
}

function manifestDirectory(baseDir: string, skillsRoot: string, skillName: string): string {
  return path.join(
    canonicalTestBase(baseDir),
    'openclaw-skill-state',
    rootKey(skillsRoot),
    'manifests',
    stateDirectory(skillName),
  );
}

function retirementDirectory(baseDir: string, skillsRoot: string, skillName: string): string {
  return path.join(
    canonicalTestBase(baseDir),
    'openclaw-skill-state',
    rootKey(skillsRoot),
    'retired-removals',
    stateDirectory(skillName),
  );
}
function transactionStateRoot(skillsRoot: string): string {
  const canonicalRoot = fs.realpathSync(skillsRoot);
  return path.join(path.dirname(canonicalRoot), '.zigrix-skill-txn', rootKey(canonicalRoot));
}

function sharedSkillLock(skillsRoot: string, skillName: string): string {
  return path.join(transactionStateRoot(skillsRoot), 'locks', `${stateDirectory(skillName)}.lock`);
}

function writeLiveLock(lock: string, operation: string): void {
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify({
    host: os.hostname(),
    pid: process.pid,
    processStart: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    operation,
    timestamp: new Date().toISOString(),
  })}\n`);
}

function inventoryDigest(entries: CleanupEntry[]): string {
  const chunks: Buffer[] = [Buffer.from('zigrix-cleanup-inventory-v1\0')];
  for (const entry of [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))) {
    const encoded = Buffer.from(entry.path);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(encoded.length);
    chunks.push(length, encoded, Buffer.from([entry.type === 'directory' ? 1 : 2]));
    if (entry.type === 'file') {
      const byteLength = Buffer.alloc(8);
      byteLength.writeBigUInt64BE(BigInt(entry.byteLength!));
      chunks.push(byteLength, Buffer.from(entry.sha256!, 'hex'));
    }
  }
  return createHash('sha256').update(Buffer.concat(chunks)).digest('hex');
}

interface TestBaseline {
  targetDigest: string;
  inventory: CleanupEntry[];
  inventoryDigest: string;
}

function readTestBaseline(baseDir: string, skillsRoot: string, skillName: string): TestBaseline {
  return JSON.parse(
    fs.readFileSync(path.join(manifestDirectory(baseDir, skillsRoot, skillName), 'stable.json'), 'utf8'),
  ) as TestBaseline;
}

function updatePending(
  baseline: TestBaseline,
  root: string,
  operationId: string,
  phase: string,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    operationId,
    operation: 'update',
    phase,
    skillName: 'zigrix-test',
    rootKey: root,
    newDigest: baseline.targetDigest,
    newInventory: baseline.inventory,
    newInventoryDigest: baseline.inventoryDigest,
    oldDigest: baseline.targetDigest,
    oldInventory: baseline.inventory,
    oldInventoryDigest: baseline.inventoryDigest,
    cleanupInventory: baseline.inventory,
    cleanupInventoryDigest: baseline.inventoryDigest,
    cleanupGeneration: 'old',
  };
}

describe('managed OpenClaw skill synchronization', () => {
  let temporary: string;
  let source: string;
  let skillsRoot: string;
  let baseDir: string;

  beforeEach(() => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-skill-sync-'));
    source = path.join(temporary, 'bundle');
    skillsRoot = path.join(temporary, 'openclaw', 'skills');
    baseDir = path.join(temporary, 'state');
    fs.mkdirSync(source, { recursive: true });
    writeSkill(source, 'zigrix-test', { 'SKILL.md': '# test\n', 'references/a.txt': 'one\n' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  const synchronize = () => synchronizeSkills({ skillsSource: source, skillsRoot, baseDir });
  it('uses one strict support manifest and keeps the documented matrix identical', () => {
    const manifest = readOpenClawSupportManifest();
    const supportDoc = fs.readFileSync(path.resolve('docs/support-matrix.md'), 'utf8');
    const table = supportDoc
      .slice(
        supportDoc.indexOf('<!-- BEGIN OPENCLAW SUPPORT MATRIX -->'),
        supportDoc.indexOf('<!-- END OPENCLAW SUPPORT MATRIX -->'),
      )
      .split('\n')
      .flatMap((line) => {
        const match = /^\|\s*(\d{4}\.\d{1,2}\.\d{1,2})\s*\|\s*([^|]+?)\s*\|$/.exec(line);
        return match
          ? [{ version: match[1]!, skillLayout: match[2]!.trim() }]
          : [];
      });

    expect(manifest).toEqual({
      schemaVersion: 1,
      versions: [{ version: '2026.4.26', skillLayout: 'managed-real-copy' }],
    });
    expect(table).toEqual(manifest.versions);
    expect(() =>
      parseOpenClawSupportManifest({
        schemaVersion: 1,
        versions: [
          { version: '2026.4.26', skillLayout: 'managed-real-copy' },
          { version: '2026.4.26', skillLayout: 'managed-real-copy' },
        ],
      }),
    ).toThrow('invalid_openclaw_support_manifest');
    expect(() =>
      parseOpenClawSupportManifest({
        schemaVersion: 1,
        versions: [
          {
            version: '2026.4.26',
            skillLayout: 'managed-real-copy',
            impliedRange: true,
          },
        ],
      }),
    ).toThrow('invalid_openclaw_support_manifest');
  });

  it('fresh-installs a real managed copy and keeps provenance loader-invisible', () => {
    const result = synchronize();
    const target = path.join(skillsRoot, 'zigrix-test');

    expect(result.ok).toBe(true);
    expect(result.synchronized).toEqual(['zigrix-test']);
    expect(result.present).toEqual(['zigrix-test']);
    expect(result.removed).toEqual([]);
    expect(result.outcomes[0]?.resultingState).toBe('present');
    expect(result.outcomes[0]?.action).toBe('fresh');
    expect(fs.lstatSync(target).isDirectory()).toBe(true);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('# test\n');
    expect(fs.readdirSync(skillsRoot)).toEqual(['zigrix-test']);
    expect(fs.existsSync(path.join(baseDir, 'openclaw-skill-state', rootKey(skillsRoot)))).toBe(true);
  });

  it('reports an unchanged rerun without replacing the target', () => {
    synchronize();
    const target = path.join(skillsRoot, 'zigrix-test');
    const before = fs.statSync(target).ino;

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.unchanged).toEqual(['zigrix-test']);
    expect(result.present).toEqual(['zigrix-test']);
    expect(result.removed).toEqual([]);
    expect(result.outcomes[0]?.resultingState).toBe('present');
    expect(fs.statSync(target).ino).toBe(before);
  });

  it('updates managed content and removes managed skills absent from the bundle', () => {
    synchronize();
    fs.writeFileSync(path.join(source, 'zigrix-test', 'SKILL.md'), '# updated\n');

    const update = synchronize();
    expect(update.synchronized).toEqual(['zigrix-test']);
    expect(update.present).toEqual(['zigrix-test']);
    expect(update.removed).toEqual([]);
    expect(update.outcomes[0]?.resultingState).toBe('present');
    expect(update.outcomes[0]?.action).toBe('update');
    expect(fs.readFileSync(path.join(skillsRoot, 'zigrix-test', 'SKILL.md'), 'utf8')).toBe('# updated\n');

    fs.rmSync(path.join(source, 'zigrix-test'), { recursive: true });
    const removal = synchronize();
    expect(removal.ok).toBe(true);
    expect(removal.synchronized).toEqual(['zigrix-test']);
    expect(removal.present).toEqual([]);
    expect(removal.removed).toEqual(['zigrix-test']);
    expect(removal.outcomes[0]?.resultingState).toBe('absent');
    expect(removal.outcomes[0]?.action).toBe('remove');
    expect(fs.existsSync(path.join(skillsRoot, 'zigrix-test'))).toBe(false);
    expect(fs.existsSync(manifestDirectory(baseDir, skillsRoot, 'zigrix-test'))).toBe(false);
  });

  it('preserves local drift and reports a readiness conflict', () => {
    synchronize();
    const target = path.join(skillsRoot, 'zigrix-test', 'SKILL.md');
    fs.writeFileSync(target, '# local edit\n');
    fs.writeFileSync(path.join(source, 'zigrix-test', 'SKILL.md'), '# bundle edit\n');

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.conflicts).toEqual(['zigrix-test']);
    expect(result.outcomes[0]?.code).toBe('managed_target_conflict');
    expect(fs.readFileSync(target, 'utf8')).toBe('# local edit\n');
  });

  it('adopts a byte-identical unowned real directory without replacement', () => {
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.cpSync(path.join(source, 'zigrix-test'), path.join(skillsRoot, 'zigrix-test'), { recursive: true });
    const before = fs.statSync(path.join(skillsRoot, 'zigrix-test')).ino;

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.synchronized).toEqual(['zigrix-test']);
    expect(result.present).toEqual(['zigrix-test']);
    expect(result.removed).toEqual([]);
    expect(result.outcomes[0]?.resultingState).toBe('present');
    expect(result.outcomes[0]?.action).toBe('adopt');
    expect(fs.statSync(path.join(skillsRoot, 'zigrix-test')).ino).toBe(before);
  });

  it('preserves foreign and broken links as conflicts', () => {
    const foreign = path.join(temporary, 'foreign');
    fs.mkdirSync(foreign);
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.symlinkSync(foreign, path.join(skillsRoot, 'zigrix-test'));

    const foreignResult = synchronize();
    expect(foreignResult.ok).toBe(false);
    expect(foreignResult.outcomes[0]?.code).toBe('foreign_skill_link');
    expect(fs.lstatSync(path.join(skillsRoot, 'zigrix-test')).isSymbolicLink()).toBe(true);

    fs.unlinkSync(path.join(skillsRoot, 'zigrix-test'));
    fs.symlinkSync(path.join(temporary, 'missing'), path.join(skillsRoot, 'zigrix-test'));
    const brokenResult = synchronize();
    expect(brokenResult.ok).toBe(false);
    expect(brokenResult.outcomes[0]?.code).toBe('foreign_skill_link');
    expect(fs.lstatSync(path.join(skillsRoot, 'zigrix-test')).isSymbolicLink()).toBe(true);
  });

  it('migrates only an exact legacy Zigrix source link to a real copy', () => {
    fs.mkdirSync(skillsRoot, { recursive: true });
    fs.symlinkSync(
      path.relative(skillsRoot, path.join(source, 'zigrix-test')),
      path.join(skillsRoot, 'zigrix-test'),
    );

    const result = synchronize();
    const target = path.join(skillsRoot, 'zigrix-test');

    expect(result.ok).toBe(true);
    expect(result.synchronized).toEqual(['zigrix-test']);
    expect(result.present).toEqual(['zigrix-test']);
    expect(result.removed).toEqual([]);
    expect(result.outcomes[0]?.resultingState).toBe('present');
    expect(result.outcomes[0]?.action).toBe('migrate');
    expect(fs.lstatSync(target).isDirectory()).toBe(true);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
  });

  it('recovers partial cleanup using the immutable survivor inventory', () => {
    synchronize();
    const key = rootKey(skillsRoot);
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const stablePath = path.join(manifests, 'stable.json');
    const baseline = JSON.parse(fs.readFileSync(stablePath, 'utf8')) as {
      targetDigest: string;
      inventory: CleanupEntry[];
      inventoryDigest: string;
    };
    const operationId = 'partial-cleanup-fixture';
    const workspace = path.join(path.dirname(skillsRoot), '.zigrix-skill-txn', key, stateDirectory('zigrix-test'), operationId);
    const trash = path.join(workspace, 'cleanup-trash', 'old');
    fs.mkdirSync(path.dirname(trash), { recursive: true });
    fs.cpSync(path.join(skillsRoot, 'zigrix-test'), trash, { recursive: true });
    fs.unlinkSync(path.join(trash, 'SKILL.md'));
    const pending = {
      schemaVersion: 1,
      operationId,
      operation: 'update',
      phase: 'CLEANUP_STARTED',
      skillName: 'zigrix-test',
      rootKey: key,
      newDigest: baseline.targetDigest,
      newInventory: baseline.inventory,
      newInventoryDigest: baseline.inventoryDigest,
      oldInventory: baseline.inventory,
      oldDigest: baseline.targetDigest,
      oldInventoryDigest: baseline.inventoryDigest,
      cleanupInventory: baseline.inventory,
      cleanupInventoryDigest: inventoryDigest(baseline.inventory),
      cleanupGeneration: 'old',
    };
    fs.writeFileSync(path.join(manifests, 'pending.json'), `${JSON.stringify(pending)}\n`);

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.synchronized).toEqual(['zigrix-test']);
    expect(result.present).toEqual(['zigrix-test']);
    expect(result.removed).toEqual([]);
    expect(result.outcomes[0]?.resultingState).toBe('present');
    expect(result.outcomes[0]?.action).toBe('recovered');
    expect(fs.existsSync(trash)).toBe(false);
    expect(fs.existsSync(path.join(manifests, 'pending.json'))).toBe(false);
    expect(fs.readFileSync(path.join(skillsRoot, 'zigrix-test', 'SKILL.md'), 'utf8')).toBe('# test\n');
  });
  it('preserves the journal and unexpected workspace survivors at cleanup completion', () => {
    synchronize();
    const key = rootKey(skillsRoot);
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const operationId = 'unexpected-workspace-survivor';
    const workspace = path.join(
      transactionStateRoot(skillsRoot),
      stateDirectory('zigrix-test'),
      operationId,
    );
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'foreign.txt'), 'preserve\n');
    fs.writeFileSync(
      path.join(manifests, 'pending.json'),
      `${JSON.stringify(updatePending(baseline, key, operationId, 'CLEANUP_COMPLETE'))}\n`,
    );

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('cleanup_survivor_conflict');
    expect(fs.existsSync(path.join(manifests, 'pending.json'))).toBe(true);
    expect(fs.readFileSync(path.join(workspace, 'foreign.txt'), 'utf8')).toBe('preserve\n');
  });
  it('rejects pending fields that are not valid for the operation and phase', () => {
    synchronize();
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const invalid = {
      schemaVersion: 1,
      operationId: 'strict-schema',
      operation: 'install',
      phase: 'PREPARED',
      skillName: 'zigrix-test',
      rootKey: rootKey(skillsRoot),
      newDigest: baseline.targetDigest,
      newInventory: baseline.inventory,
      newInventoryDigest: baseline.inventoryDigest,
      cleanupGeneration: 'old',
    };
    fs.writeFileSync(path.join(manifests, 'pending.json'), `${JSON.stringify(invalid)}\n`);

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('corrupt_skill_state');
    expect(fs.readFileSync(path.join(skillsRoot, 'zigrix-test', 'SKILL.md'), 'utf8')).toBe('# test\n');
  });

  it('rejects phases that are impossible for the pending operation', () => {
    synchronize();
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const invalid = {
      schemaVersion: 1,
      operationId: 'invalid-phase',
      operation: 'install',
      phase: 'OLD_MOVED',
      skillName: 'zigrix-test',
      rootKey: rootKey(skillsRoot),
      newDigest: baseline.targetDigest,
      newInventory: baseline.inventory,
      newInventoryDigest: baseline.inventoryDigest,
    };
    fs.writeFileSync(path.join(manifests, 'pending.json'), `${JSON.stringify(invalid)}\n`);

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('corrupt_skill_state');
  });

  it('rejects a non-fixed cleanup generation without touching an external path', () => {
    synchronize();
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const invalid = updatePending(baseline, rootKey(skillsRoot), 'escaping-cleanup', 'CLEANUP_STARTED');
    invalid.cleanupGeneration = '../../../../outside';
    const outside = path.join(temporary, 'outside');
    fs.writeFileSync(outside, 'keep\n');
    fs.writeFileSync(path.join(manifests, 'pending.json'), `${JSON.stringify(invalid)}\n`);

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('corrupt_skill_state');
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep\n');
  });

  it('reclassifies the current bundle after replay instead of reporting stale recovery success', () => {
    synchronize();
    const key = rootKey(skillsRoot);
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const operationId = 'reclassify-after-replay';
    const workspace = path.join(
      path.dirname(skillsRoot),
      '.zigrix-skill-txn',
      key,
      stateDirectory('zigrix-test'),
      operationId,
    );
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(
      path.join(manifests, 'pending.json'),
      `${JSON.stringify(updatePending(baseline, key, operationId, 'CLEANUP_COMPLETE'))}\n`,
    );
    fs.writeFileSync(path.join(source, 'zigrix-test', 'SKILL.md'), '# newest bundle\n');

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.outcomes[0]?.action).toBe('update');
    expect(fs.readFileSync(path.join(skillsRoot, 'zigrix-test', 'SKILL.md'), 'utf8')).toBe('# newest bundle\n');
  });

  it('keeps abandoned atomic-write temporaries outside the manifest scanner', () => {
    synchronize();
    const temporaryRoot = path.join(
      baseDir,
      'openclaw-skill-state',
      rootKey(skillsRoot),
      'temporary',
    );
    fs.writeFileSync(path.join(temporaryRoot, 'abandoned.json'), '{');

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.unchanged).toEqual(['zigrix-test']);
  });
  it('serializes a skill across base directories through the shared destination lock', () => {
    synchronize();
    const lock = sharedSkillLock(skillsRoot, 'zigrix-test');
    writeLiveLock(lock, 'first-base-owner');
    const otherBase = path.join(temporary, 'other-state');

    const result = synchronizeSkills({ skillsSource: source, skillsRoot, baseDir: otherBase });

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('skill_lock_busy');
    expect(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).operation).toBe('first-base-owner');
    expect(fs.existsSync(manifestDirectory(otherBase, skillsRoot, 'zigrix-test'))).toBe(false);
  });

  it('does not let a delayed stale reaper move a lock published by another acquisition contender', () => {
    synchronize();
    const lock = sharedSkillLock(skillsRoot, 'zigrix-test');
    fs.mkdirSync(lock);
    const old = new Date(0);
    fs.utimesSync(lock, old, old);
    const originalRename = fs.renameSync;
    let firstReaperDestination: string | undefined;
    let nestedResult: ReturnType<typeof synchronize> | undefined;
    let delayedRenameCode: string | undefined;
    let freshOwnerBefore: string | undefined;
    let freshOwnerAfter: string | undefined;
    let freshInodeBefore: number | undefined;
    let freshInodeAfter: number | undefined;
    let guardReadyBeforeDelayedRename = false;
    let quarantinedChildNonempty = false;

    vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      const sourcePath = String(from);
      const destinationPath = String(to);
      if (!firstReaperDestination && sourcePath === lock && path.basename(destinationPath) === 'lock') {
        firstReaperDestination = destinationPath;
        nestedResult = synchronize();
        const error = Object.assign(new Error('delayed stale rename was fenced'), {
          code: delayedRenameCode ?? 'ENOTEMPTY',
        });
        throw error;
      }
      if (
        firstReaperDestination &&
        delayedRenameCode === undefined &&
        destinationPath === lock &&
        sourcePath.includes('.initializing-')
      ) {
        originalRename(from, to);
        freshOwnerBefore = JSON.parse(
          fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'),
        ).operation as string;
        freshInodeBefore = fs.lstatSync(lock).ino;
        guardReadyBeforeDelayedRename = fs.existsSync(
          path.join(path.dirname(firstReaperDestination), 'ready.json'),
        );
        quarantinedChildNonempty = fs.readdirSync(firstReaperDestination).length > 0;
        try {
          originalRename(lock, firstReaperDestination);
        } catch (error) {
          delayedRenameCode = (error as NodeJS.ErrnoException).code;
        }
        freshOwnerAfter = JSON.parse(
          fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'),
        ).operation as string;
        freshInodeAfter = fs.lstatSync(lock).ino;
        return;
      }
      return originalRename(from, to);
    });

    const result = synchronize();

    expect(nestedResult?.ok).toBe(true);
    expect(delayedRenameCode).toMatch(/^(EEXIST|ENOTEMPTY)$/);
    expect(freshOwnerBefore).toBeDefined();
    expect(freshOwnerAfter).toBe(freshOwnerBefore);
    expect(freshInodeAfter).toBe(freshInodeBefore);
    expect(guardReadyBeforeDelayedRename).toBe(true);
    expect(quarantinedChildNonempty).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.unchanged).toEqual(['zigrix-test']);
  });

  it('fails readiness for an empty bundle with no managed manifests', () => {
    fs.rmSync(path.join(source, 'zigrix-test'), { recursive: true });

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes).toEqual([
      expect.objectContaining({ skill: '*', status: 'conflict', code: 'empty_skill_bundle' }),
    ]);
  });

  it('represents removal-only reconciliation and removes its manifest state', () => {
    synchronize();
    fs.rmSync(path.join(source, 'zigrix-test'), { recursive: true });

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.present).toEqual([]);
    expect(result.removed).toEqual(['zigrix-test']);
    expect(result.outcomes).toEqual([
      {
        skill: 'zigrix-test',
        status: 'synchronized',
        action: 'remove',
        resultingState: 'absent',
      },
    ]);
    expect(fs.existsSync(path.join(skillsRoot, 'zigrix-test'))).toBe(false);
    expect(fs.existsSync(manifestDirectory(baseDir, skillsRoot, 'zigrix-test'))).toBe(false);
  });
  it.each(['rename', 'stable', 'pending'] as const)(
    'recovers removal retirement after a crash at the %s point',
    (crashPoint) => {
      synchronize();
      fs.rmSync(path.join(source, 'zigrix-test'), { recursive: true });
      const manifest = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
      const retired = retirementDirectory(baseDir, skillsRoot, 'zigrix-test');
      let crashed = false;
      let spy: ReturnType<typeof vi.spyOn>;

      if (crashPoint === 'rename') {
        const originalRename = fs.renameSync;
        spy = vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
          if (!crashed && String(from) === manifest && String(to) === retired) {
            originalRename(from, to);
            crashed = true;
            throw Object.assign(new Error('simulated retirement crash'), { code: 'EIO' });
          }
          return originalRename(from, to);
        });
      } else {
        const originalUnlink = fs.unlinkSync;
        spy = vi.spyOn(fs, 'unlinkSync').mockImplementation((target: fs.PathLike) => {
          if (!crashed && String(target) === path.join(retired, `${crashPoint}.json`)) {
            originalUnlink(target);
            crashed = true;
            throw Object.assign(new Error('simulated retirement crash'), { code: 'EIO' });
          }
          return originalUnlink(target);
        });
      }

      const interrupted = synchronize();
      spy.mockRestore();

      expect(interrupted.ok).toBe(false);
      expect(crashed).toBe(true);
      expect(fs.existsSync(manifest)).toBe(false);
      expect(fs.existsSync(retired)).toBe(true);

      const recovered = synchronize();

      expect(recovered.ok).toBe(true);
      expect(recovered.synchronized).toEqual(['zigrix-test']);
      expect(recovered.present).toEqual([]);
      expect(recovered.removed).toEqual(['zigrix-test']);
      expect(recovered.outcomes).toEqual([
        {
          skill: 'zigrix-test',
          status: 'synchronized',
          action: 'recovered',
          resultingState: 'absent',
        },
      ]);
      expect(fs.existsSync(retired)).toBe(false);
    },
  );

  it('keeps a retired removal journal when unexpected survivors appear', () => {
    synchronize();
    fs.rmSync(path.join(source, 'zigrix-test'), { recursive: true });
    const manifest = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const retired = retirementDirectory(baseDir, skillsRoot, 'zigrix-test');
    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
      if (String(from) === manifest && String(to) === retired) {
        originalRename(from, to);
        throw Object.assign(new Error('simulated retirement crash'), { code: 'EIO' });
      }
      return originalRename(from, to);
    });

    expect(synchronize().ok).toBe(false);
    spy.mockRestore();
    fs.writeFileSync(path.join(retired, 'foreign.txt'), 'preserve\n');

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('cleanup_survivor_conflict');
    expect(fs.existsSync(path.join(retired, 'pending.json'))).toBe(true);
    expect(fs.readFileSync(path.join(retired, 'foreign.txt'), 'utf8')).toBe('preserve\n');
  });

  it('quarantines old ownerless and malformed locks and atomically publishes replacements', () => {
    synchronize();
    const stateRoot = transactionStateRoot(skillsRoot);
    const lock = sharedSkillLock(skillsRoot, 'zigrix-test');
    fs.mkdirSync(lock);
    const old = new Date(0);
    fs.utimesSync(lock, old, old);

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.unchanged).toEqual(['zigrix-test']);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readdirSync(path.join(stateRoot, 'quarantine'))).toHaveLength(1);

    fs.writeFileSync(lock, '{');
    fs.utimesSync(lock, old, old);
    const malformed = synchronize();

    expect(malformed.ok).toBe(true);
    expect(malformed.unchanged).toEqual(['zigrix-test']);
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readdirSync(path.join(stateRoot, 'quarantine'))).toHaveLength(2);
  });
  it.each(['exact', 'mismatch'] as const)(
    'handles an interrupted stale-lock quarantine %s tuple fail-closed',
    (tuple) => {
      synchronize();
      const lock = sharedSkillLock(skillsRoot, 'zigrix-test');
      fs.mkdirSync(lock);
      const old = new Date(0);
      fs.utimesSync(lock, old, old);
      const originalRename = fs.renameSync;
      let crashed = false;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
        if (!crashed && String(from) === lock && path.basename(String(to)) === 'lock') {
          originalRename(from, to);
          crashed = true;
          throw Object.assign(new Error('simulated stale-lock quarantine crash'), { code: 'EIO' });
        }
        return originalRename(from, to);
      });

      const interrupted = synchronize();
      spy.mockRestore();

      expect(interrupted.ok).toBe(false);
      expect(crashed).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
      const quarantine = path.join(transactionStateRoot(skillsRoot), 'quarantine');
      const [guardName] = fs.readdirSync(quarantine);
      const guard = path.join(quarantine, guardName!);
      const moved = path.join(guard, 'lock');
      expect(fs.existsSync(path.join(guard, 'ready.json'))).toBe(false);

      if (tuple === 'mismatch') {
        fs.writeFileSync(path.join(moved, 'unexpected'), 'changes observed state\n');
      }
      const result = synchronize();

      if (tuple === 'mismatch') {
        expect(result.ok).toBe(false);
        expect(result.outcomes[0]?.code).toBe('skill_lock_busy');
        expect(fs.existsSync(path.join(guard, 'ready.json'))).toBe(false);
      } else {
        expect(result.ok).toBe(true);
        expect(result.unchanged).toEqual(['zigrix-test']);
        expect(fs.existsSync(path.join(guard, 'ready.json'))).toBe(true);
        expect(fs.existsSync(path.join(moved, '.zigrix-quarantine-fence.json'))).toBe(true);
      }
    },
  );

  it('uses injective per-skill state directories for dotted skill names', () => {
    writeSkill(source, 'zigrix-test.pending', { 'SKILL.md': '# dotted\n' });

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(result.outcomes.map((outcome) => outcome.action)).toEqual(['fresh', 'fresh']);
    const manifests = path.join(baseDir, 'openclaw-skill-state', rootKey(skillsRoot), 'manifests');
    expect(fs.readdirSync(manifests).sort()).toEqual([
      stateDirectory('zigrix-test'),
      stateDirectory('zigrix-test.pending'),
    ].sort());
    expect(fs.existsSync(path.join(manifests, stateDirectory('zigrix-test'), 'stable.json'))).toBe(true);
    expect(fs.existsSync(path.join(manifests, stateDirectory('zigrix-test.pending'), 'stable.json'))).toBe(true);
  });
  it('restores a changed moved tree before installing the staged replacement', () => {
    synchronize();
    const key = rootKey(skillsRoot);
    const manifests = manifestDirectory(baseDir, skillsRoot, 'zigrix-test');
    const baseline = readTestBaseline(baseDir, skillsRoot, 'zigrix-test');
    const operationId = 'changed-moved-tree';
    const workspace = path.join(
      path.dirname(skillsRoot),
      '.zigrix-skill-txn',
      key,
      stateDirectory('zigrix-test'),
      operationId,
    );
    const stage = path.join(workspace, 'stage');
    const backup = path.join(workspace, 'backup');
    fs.mkdirSync(workspace, { recursive: true });
    fs.cpSync(path.join(skillsRoot, 'zigrix-test'), stage, { recursive: true });
    fs.renameSync(path.join(skillsRoot, 'zigrix-test'), backup);
    fs.writeFileSync(path.join(backup, 'SKILL.md'), '# changed after move\n');
    fs.writeFileSync(
      path.join(manifests, 'pending.json'),
      `${JSON.stringify(updatePending(baseline, key, operationId, 'PREPARED'))}\n`,
    );

    const result = synchronize();

    expect(result.ok).toBe(false);
    expect(result.outcomes[0]?.code).toBe('cleanup_survivor_conflict');
    expect(fs.readFileSync(path.join(skillsRoot, 'zigrix-test', 'SKILL.md'), 'utf8')).toBe('# changed after move\n');
    expect(fs.existsSync(stage)).toBe(true);
    expect(fs.existsSync(backup)).toBe(false);
  });

  it('rejects canonical state and transaction overlaps before creating sync metadata', () => {
    for (const kind of ['state', 'transaction'] as const) {
      const fixture = path.join(temporary, kind);
      const fixtureSkills = path.join(fixture, 'openclaw', 'skills');
      const fixtureBase = path.join(fixture, 'base');
      fs.mkdirSync(fixtureSkills, { recursive: true });
      const key = rootKey(fixtureSkills);
      const fixtureSource = kind === 'state'
        ? path.join(fixtureBase, 'openclaw-skill-state', key, 'bundle')
        : path.join(path.dirname(fixtureSkills), '.zigrix-skill-txn', key, 'bundle');
      fs.mkdirSync(fixtureSource, { recursive: true });
      writeSkill(fixtureSource, 'fixture', { 'SKILL.md': '# fixture\n' });

      const result = synchronizeSkills({
        skillsSource: fixtureSource,
        skillsRoot: fixtureSkills,
        baseDir: fixtureBase,
      });

      expect(result.ok).toBe(false);
      expect(result.outcomes[0]?.code).toBe('invalid_sync_path');
      expect(fs.existsSync(path.join(fixtureSkills, 'fixture'))).toBe(false);
      expect(fs.existsSync(path.join(fixtureBase, 'openclaw-skill-state', key, 'manifests'))).toBe(false);
    }
  });

  it('fsyncs both parents for cross-directory replacement renames', () => {
    synchronize();
    fs.writeFileSync(path.join(source, 'zigrix-test', 'SKILL.md'), '# update\n');
    const opened: string[] = [];
    const originalOpen = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (flags === 'r') opened.push(String(target));
      return originalOpen(target, flags, mode);
    }) as typeof fs.openSync);

    const result = synchronize();

    expect(result.ok).toBe(true);
    expect(opened).toContain(fs.realpathSync(skillsRoot));
    expect(opened.some((target) => target.includes('.zigrix-skill-txn'))).toBe(true);
  });
  it('keeps the install flag on the canonical skills-only configure path', () => {
    const script = fs.readFileSync(path.join(process.cwd(), 'install.sh'), 'utf8');

    expect(script).toContain('"$ZIGRIX_SOURCE" configure --section skills --yes');
    expect(script).not.toContain('zigrix onboard --yes');
    expect(script).toContain('ZIGRIX_CONFIG_PATH="$HOME/.zigrix/zigrix.config.json"');
    expect(script).toContain('Zigrix is not initialized at $ZIGRIX_CONFIG_PATH');
    expect(script).toContain(
      'OpenClaw skill synchronization failed; see the configure diagnostics above for the actual cause.',
    );
  });
});
