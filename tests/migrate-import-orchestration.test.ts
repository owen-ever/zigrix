import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import type { ZigrixConfig } from '../src/config/schema.js';
import {
  importOrchestrationState,
  mapLegacyStatusToLifecycle,
  rollbackMigration,
  setMigrationMutationTestHook,
} from '../src/migrate/import-orchestration.js';
import { readAuthorityMarker, recordCanonicalBusinessMutation, setAuthorityMutationTestHooks } from '../src/state/authority.js';
import { listGoalRecords, validateGoalRecord } from '../src/state/goals.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from '../src/state/paths.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['dist/index.js', ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
  });
}

const STATUS_CASES = [
  ['OPEN', 'grandfathered_open'],
  ['IN_PROGRESS', 'active_unmanaged'],
  ['BLOCKED', 'blocked'],
  ['DONE_PENDING_REPORT', 'terminal_pending_report'],
  ['REPORTED', 'terminal_reported'],
] as const;

function sha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function manifestCommittedGeneration(manifest: {
  projections: Array<{ destinationPath: string; contentHash: string }>;
  businessEntries: Array<{ destinationPath: string; contentHash: string }>;
}): string {
  return createHash('sha256').update(
    [...manifest.projections, ...manifest.businessEntries]
      .sort((left, right) => left.destinationPath.localeCompare(right.destinationPath))
      .map((entry) => `${entry.destinationPath}\0${entry.contentHash}\n`)
      .join(''),
  ).digest('hex');
}

function harness(prefix: string): { root: string; paths: ZigrixPaths; legacyDir: string; taskIds: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const paths = resolvePaths(buildDefaultConfig(path.join(root, 'state')) as unknown as ZigrixConfig);
  ensureBaseState(paths);
  const legacyDir = path.join(root, 'legacy-orchestration');
  const tasksDir = path.join(legacyDir, 'tasks');
  const promptsDir = path.join(legacyDir, 'prompts');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(promptsDir, { recursive: true });

  const events: Array<Record<string, unknown>> = [];
  const statusBuckets: Record<string, string[]> = {};
  const taskIds = STATUS_CASES.map(([status], index) => {
    const taskId = `DEV-20260713-${String(index + 1).padStart(3, '0')}`;
    fs.writeFileSync(path.join(tasksDir, `${taskId}.meta.json`), `${JSON.stringify({
      taskId,
      title: `${status} legacy task`,
      description: `legacy ${status}`,
      scale: 'normal',
      status,
      createdAt: '2026-07-13T00:00:00.000Z',
      updatedAt: '2026-07-13T00:01:00.000Z',
      requiredAgents: ['qa-main'],
      qaAgentId: 'qa-main',
      qaVerification: { complete: true },
      completion: { complete: true },
      approvals: [{ id: 'untrusted-legacy-approval' }],
      executionUnits: [{ id: 'legacy-unit', requiredTests: ['legacy-test'] }],
    }, null, 2)}\n`);
    fs.writeFileSync(path.join(tasksDir, `${taskId}.md`), `# ${status} legacy task\n\n- Status: \`${status}\`\n`);
    events.push({ ts: '2026-07-13T00:01:00.000Z', event: 'legacy_status', taskId, status, payload: { qaComplete: true } });
    statusBuckets[status] = [taskId];
    return taskId;
  });

  const evidenceDir = path.join(legacyDir, 'evidence', taskIds[4] as string);
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'qa-main.json'), `${JSON.stringify({ agentId: 'qa-main', evidence: { legacy: true } })}\n`);
  fs.writeFileSync(path.join(evidenceDir, '_merged.json'), `${JSON.stringify({ complete: true, qaVerification: { complete: true }, requiredTests: ['legacy-test'] })}\n`);
  fs.writeFileSync(path.join(promptsDir, 'legacy-dispatch.md'), '# inspectable legacy prompt\n');
  fs.writeFileSync(path.join(legacyDir, 'tasks.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  fs.writeFileSync(path.join(legacyDir, 'index.json'), `${JSON.stringify({ statusBuckets, activeTasks: {} }, null, 2)}\n`);
  return { root, paths, legacyDir, taskIds };
}

function cliHarness(prefix: string) {
  const fixture = harness(prefix);
  const configHome = path.join(fixture.root, '.zigrix');
  fs.mkdirSync(configHome, { recursive: true });
  fs.writeFileSync(
    path.join(configHome, 'zigrix.config.json'),
    `${JSON.stringify(buildDefaultConfig(fixture.paths.baseDir), null, 2)}\n`,
  );
  return {
    ...fixture,
    env: { ...process.env, HOME: fixture.root },
  };
}

function migrationStages(paths: ZigrixPaths): string[] {
  return fs.readdirSync(paths.snapshotsDir)
    .filter((name) => name.startsWith('migration-'))
    .map((name) => path.join(paths.snapshotsDir, name));
}

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));
describe('orchestration migration transaction', () => {
  it('maps every legacy status into provenance-only Goal membership', () => {
    for (const [legacy, lifecycle] of STATUS_CASES) expect(mapLegacyStatusToLifecycle(legacy)).toBe(lifecycle);
    expect(() => mapLegacyStatusToLifecycle('DONE')).toThrow(/unsupported legacy status/);

    const { paths, legacyDir, taskIds } = harness('zigrix-migrate-statuses-');
    const report = importOrchestrationState(paths, { fromDir: legacyDir });
    const goals = listGoalRecords(paths);

    expect(report.ok).toBe(true);
    expect(report.action).toBe('migrate.import-orchestration');
    expect(report.fromDir).toBe(fs.realpathSync(legacyDir));
    expect(report.importedTaskIds).toEqual(taskIds);
    expect(report.cutover.markerLast).toBe(true);
    expect(report.rollback).toMatchObject({ eligible: true, businessMutationGeneration: 0 });
    expect(goals).toHaveLength(1);
    expect(goals[0]?.status).toBe('open');
    expect(goals[0]?.approvals).toEqual([]);
    expect(goals[0]?.revision).toBe(0);
    expect(goals[0]?.taskMemberships.map((membership) => membership.lifecycle)).toEqual(STATUS_CASES.map(([, lifecycle]) => lifecycle));
    expect(goals[0]?.taskMemberships.every((membership) => membership.requiredUnitIds.length === 0)).toBe(true);
    expect(goals[0]?.legacyProvenance).toHaveLength(taskIds.length);

    for (const provenance of goals[0]?.legacyProvenance ?? []) {
      expect(provenance.sourcePath).toBe(`tasks/${provenance.taskId}.meta.json`);
      expect(provenance.sourceHash).toBe(sha256(path.join(legacyDir, provenance.sourcePath)));
      expect(provenance.legacyStatus).toBe(STATUS_CASES[taskIds.indexOf(provenance.taskId)]?.[0]);
    }

    expect(fs.readdirSync(paths.dispatchAttemptsDir)).toEqual([]);
    for (const taskId of taskIds) {
      const projection = JSON.parse(fs.readFileSync(path.join(paths.tasksDir, `${taskId}.meta.json`), 'utf8')) as Record<string, unknown>;
      expect(projection.workerSessions).toEqual({});
      expect(projection).not.toHaveProperty('qaAgentId');
      expect(projection).not.toHaveProperty('qaVerification');
      expect(projection).not.toHaveProperty('completion');
      expect(projection).not.toHaveProperty('approvals');
      expect(projection).not.toHaveProperty('executionUnits');
      expect(fs.readFileSync(path.join(paths.tasksDir, `${taskId}.source-meta.json`), 'utf8')).toContain('untrusted-legacy-approval');
    }
    expect(fs.existsSync(path.join(paths.evidenceDir, taskIds[4] as string, '_merged.json'))).toBe(false);
    expect(fs.existsSync(path.join(paths.evidenceDir, taskIds[4] as string, 'legacy-_merged.json'))).toBe(false);
    const authority = readAuthorityMarker(paths);
    expect(authority.state).toBe('canonical');
    if (authority.state === 'canonical') {
      const sourceMerged = path.join(
        paths.baseDir,
        path.dirname(authority.marker.manifestPath as string),
        'source',
        'evidence',
        taskIds[4] as string,
        '_merged.json',
      );
      expect(fs.readFileSync(sourceMerged, 'utf8')).toContain('requiredTests');
    }
    expect(report.counts.imported.mergedFiles).toBe(0);
  });

  it('aborts when the source generation changes after durable staging and before cutover', () => {
    const { paths, legacyDir, taskIds } = harness('zigrix-migrate-source-race-');
    let manifestPath = '';
    expect(() => importOrchestrationState(paths, {
      fromDir: legacyDir,
      hooks: {
        afterStageDurable(context) {
          manifestPath = context.manifestPath;
          fs.appendFileSync(path.join(legacyDir, 'tasks', `${taskIds[0]}.md`), '\nsource changed\n');
        },
      },
    })).toThrow(/source changed during migration/);

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.statSync(manifestPath).size).toBeGreaterThan(0);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    expect(listGoalRecords(paths)).toEqual([]);
  });

  it('persists a staged manifest, resumes an exact-hash crash orphan, and writes authority last', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-restart-');
    const fsync = vi.spyOn(fs, 'fsyncSync');
    let manifestPath = '';
    let fsyncCountAtDurableHook = 0;
    expect(() => importOrchestrationState(paths, {
      fromDir: legacyDir,
      hooks: {
        afterStageDurable(context) {
          manifestPath = context.manifestPath;
          fsyncCountAtDurableHook = fsync.mock.calls.length;
          throw new Error('simulated crash after durable staging');
        },
      },
    })).toThrow(/simulated crash/);

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fsyncCountAtDurableHook).toBeGreaterThan(0);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    let observedBeforeMarker = false;
    const report = importOrchestrationState(paths, {
      fromDir: legacyDir,
      hooks: {
        beforeAuthorityWrite({ goalPath, markerPath, reportPath }) {
          expect(fs.existsSync(goalPath)).toBe(true);
          expect(fs.existsSync(markerPath)).toBe(false);
          expect(fs.existsSync(reportPath)).toBe(true);
          expect(JSON.parse(fs.readFileSync(reportPath, 'utf8'))).toMatchObject({
            ok: true,
            stateCheck: { ok: true, mode: 'migration_integrity' },
          });
          observedBeforeMarker = true;
        },
      },
    });
    expect(observedBeforeMarker).toBe(true);
    expect(report.cutover.idempotent).toBe(false);
    expect(readAuthorityMarker(paths).state).toBe('canonical');
    expect(fsync).toHaveBeenCalled();
    fsync.mockRestore();
  });

  it('quarantines a corrupt present marker and never falls back to legacy', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-corrupt-marker-');
    fs.writeFileSync(paths.authorityMarkerFile, '{"schemaVersion":999,"authority":"legacy"}\n');

    expect(() => importOrchestrationState(paths, { fromDir: legacyDir })).toThrow(/corrupt canonical authority.*legacy fallback is disabled/);
    const authority = readAuthorityMarker(paths);
    expect(authority.state).toBe('corrupt_canonical');
    if (authority.state === 'corrupt_canonical') {
      expect(fs.existsSync(authority.quarantinePath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(authority.quarantinePath, 'utf8'))).toMatchObject({ sourceHash: authority.sourceHash });
    }
    expect(listGoalRecords(paths)).toEqual([]);
  });

  it('reattaches only an exact owned orphan and quarantines a source-generation mismatch', () => {
    const exact = harness('zigrix-migrate-orphan-exact-');
    expect(() => importOrchestrationState(exact.paths, {
      fromDir: exact.legacyDir,
      hooks: { afterStageDurable: () => { throw new Error('crash'); } },
    })).toThrow('crash');
    const exactStage = migrationStages(exact.paths)[0];
    const exactReport = importOrchestrationState(exact.paths, { fromDir: exact.legacyDir });
    const exactMarker = JSON.parse(fs.readFileSync(exact.paths.authorityMarkerFile, 'utf8')) as { manifestPath: string };
    expect(fs.existsSync(path.join(exact.paths.baseDir, exactMarker.manifestPath))).toBe(true);
    expect(exactReport.epoch).toBe(path.basename(exactStage as string).replace('migration-', ''));

    const mismatch = harness('zigrix-migrate-orphan-mismatch-');
    expect(() => importOrchestrationState(mismatch.paths, {
      fromDir: mismatch.legacyDir,
      hooks: { afterStageDurable: () => { throw new Error('crash'); } },
    })).toThrow('crash');
    fs.appendFileSync(path.join(mismatch.legacyDir, 'index.json'), '\n');
    expect(() => importOrchestrationState(mismatch.paths, { fromDir: mismatch.legacyDir })).toThrow(/orphan hash mismatch quarantined/);
    expect(fs.readdirSync(mismatch.paths.quarantineDir).some((name) => name.startsWith('migration_orphan_mismatch-'))).toBe(true);
    expect(readAuthorityMarker(mismatch.paths).state).toBe('legacy');
  });

  it('allows rollback only before a canonical business mutation and preserves diagnostics', () => {
    const before = harness('zigrix-migrate-rollback-before-');
    const report = importOrchestrationState(before.paths, { fromDir: before.legacyDir });
    const goalFiles = fs.readdirSync(before.paths.goalsDir);
    const rolledBack = rollbackMigration(before.paths, { epoch: report.epoch, expectedAuthorityGeneration: report.cutover.authorityGeneration });
    expect(rolledBack.rollback).toMatchObject({ boundary: 'rolled_back_before_business_mutation', preservedCanonicalDiagnostics: true });
    expect(readAuthorityMarker(before.paths).state).toBe('legacy');
    expect(fs.readdirSync(before.paths.goalsDir)).toEqual(goalFiles);

    const after = harness('zigrix-migrate-rollback-after-');
    const afterReport = importOrchestrationState(after.paths, { fromDir: after.legacyDir });
    const mutatedMarker = recordCanonicalBusinessMutation(after.paths, afterReport.cutover.authorityGeneration);
    expect(() => rollbackMigration(after.paths, { epoch: afterReport.epoch, expectedAuthorityGeneration: mutatedMarker.authorityGeneration })).toThrow(/rollback_boundary_passed.*roll forward only/);
    expect(readAuthorityMarker(after.paths).state).toBe('canonical');
  });

  it('fails closed under a concurrent global epoch lock', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-lock-');
    const lockPath = path.join(paths.locksDir, 'migration-epoch.lock');
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: process.pid }));
    expect(() => importOrchestrationState(paths, { fromDir: legacyDir })).toThrow(/migration epoch lock is already held/);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
  });

  it('is idempotent for a repeated exact import without changing canonical identity', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-idempotent-');
    const first = importOrchestrationState(paths, { fromDir: legacyDir });
    const firstGoal = fs.readFileSync(path.join(paths.goalsDir, fs.readdirSync(paths.goalsDir)[0] as string));
    const second = importOrchestrationState(paths, { fromDir: legacyDir });
    const secondGoal = fs.readFileSync(path.join(paths.goalsDir, fs.readdirSync(paths.goalsDir)[0] as string));

    expect(second.epoch).toBe(first.epoch);
    expect(second.sourceGeneration).toBe(first.sourceGeneration);
    expect(second.cutover.authorityGeneration).toBe(first.cutover.authorityGeneration);
    expect(second.cutover.idempotent).toBe(true);
    expect(secondGoal.equals(firstGoal)).toBe(true);
    expect(listGoalRecords(paths)).toHaveLength(1);
  });
  it('uses immutable snapshot bytes when a transient source change is restored before the fence', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-transient-restore-');
    const indexPath = path.join(legacyDir, 'index.json');
    const original = fs.readFileSync(indexPath);
    const report = importOrchestrationState(paths, {
      fromDir: legacyDir,
      hooks: {
        afterStageDurable() {
          fs.writeFileSync(indexPath, '{"statusBuckets":{"OPEN":[]}}\n');
          fs.writeFileSync(indexPath, original);
        },
      },
    });
    expect(report.ok).toBe(true);
    expect(fs.readFileSync(paths.indexFile).equals(original)).toBe(true);
  });

  it('fails closed on manifest, staged Goal, and staged source-entry tampering', () => {
    for (const target of ['manifest', 'goal', 'source'] as const) {
      const fixture = harness(`zigrix-migrate-stage-tamper-${target}-`);
      expect(() => importOrchestrationState(fixture.paths, {
        fromDir: fixture.legacyDir,
        hooks: { afterStageDurable: () => { throw new Error('crash'); } },
      })).toThrow('crash');
      const stage = migrationStages(fixture.paths)[0] as string;
      if (target === 'manifest') {
        const manifestPath = path.join(stage, 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        manifest.committedGeneration = '0'.repeat(64);
        fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      } else if (target === 'goal') {
        fs.appendFileSync(path.join(stage, 'canonical', 'goal.json'), '\n');
      } else {
        fs.appendFileSync(path.join(stage, 'source', 'index.json'), '\n');
      }
      expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
        .toThrow(/orphan.*integrity|orphan.*hash mismatch/);
      expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
    }
  });

  it('treats canonical repeats as read-only verification and never recreates missing state', () => {
    const deleted = harness('zigrix-migrate-repeat-delete-');
    importOrchestrationState(deleted.paths, { fromDir: deleted.legacyDir });
    const deletedPath = path.join(deleted.paths.tasksDir, `${deleted.taskIds[0]}.meta.json`);
    fs.unlinkSync(deletedPath);
    expect(() => importOrchestrationState(deleted.paths, { fromDir: deleted.legacyDir }))
      .toThrow(/corrupt canonical state/);
    expect(fs.existsSync(deletedPath)).toBe(false);

    const extra = harness('zigrix-migrate-repeat-extra-');
    importOrchestrationState(extra.paths, { fromDir: extra.legacyDir });
    const extraPath = path.join(extra.paths.tasksDir, 'unexpected.json');
    fs.writeFileSync(extraPath, '{}\n');
    expect(() => importOrchestrationState(extra.paths, { fromDir: extra.legacyDir }))
      .toThrow(/corrupt canonical state/);
    expect(fs.existsSync(extraPath)).toBe(true);
  });

  it('rejects malformed, wrong-shape, and unreadable present metadata without fallback', () => {
    const malformed = harness('zigrix-migrate-malformed-meta-');
    const malformedPath = path.join(malformed.legacyDir, 'tasks', `${malformed.taskIds[0]}.meta.json`);
    fs.writeFileSync(malformedPath, '{"status":');
    expect(() => importOrchestrationState(malformed.paths, { fromDir: malformed.legacyDir }))
      .toThrow(new RegExp(`malformed JSON at tasks/${malformed.taskIds[0]}\\.meta\\.json \\([0-9a-f]{64}\\)`));

    const wrongShape = harness('zigrix-migrate-shape-meta-');
    fs.writeFileSync(path.join(wrongShape.legacyDir, 'tasks', `${wrongShape.taskIds[0]}.meta.json`), '[]\n');
    expect(() => importOrchestrationState(wrongShape.paths, { fromDir: wrongShape.legacyDir }))
      .toThrow(/wrong-shape JSON.*expected an object/);

    const unreadable = harness('zigrix-migrate-unreadable-meta-');
    const unreadablePath = path.join(unreadable.legacyDir, 'tasks', `${unreadable.taskIds[0]}.meta.json`);
    fs.chmodSync(unreadablePath, 0o000);
    try {
      expect(() => importOrchestrationState(unreadable.paths, { fromDir: unreadable.legacyDir }))
        .toThrow(new RegExp(unreadable.taskIds[0] as string));
    } finally {
      fs.chmodSync(unreadablePath, 0o600);
    }
  });

  it('preserves review evidence and blocks cutover for unsupported task IDs', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-skipped-id-');
    fs.writeFileSync(path.join(legacyDir, 'tasks', 'unsupported.meta.json'), '{}\n');
    expect(() => importOrchestrationState(paths, { fromDir: legacyDir }))
      .toThrow(/unsupported legacy task IDs require migration review.*preserved review evidence/);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    expect(fs.readdirSync(paths.quarantineDir).some((name) => name.startsWith('migration_review_required-'))).toBe(true);
  });

  it('rejects source and destination symlinks plus physical overlap before migration writes', () => {
    const rootLink = harness('zigrix-migrate-source-root-link-');
    const linkedSource = path.join(rootLink.root, 'legacy-link');
    fs.symlinkSync(rootLink.legacyDir, linkedSource);
    expect(() => importOrchestrationState(rootLink.paths, { fromDir: linkedSource })).toThrow(/root must be a real directory/);

    const nestedLink = harness('zigrix-migrate-source-nested-link-');
    fs.symlinkSync(path.join(nestedLink.legacyDir, 'index.json'), path.join(nestedLink.legacyDir, 'tasks', 'linked.json'));
    expect(() => importOrchestrationState(nestedLink.paths, { fromDir: nestedLink.legacyDir })).toThrow(/unsupported symlink/);
    const danglingSource = harness('zigrix-migrate-source-dangling-link-');
    fs.symlinkSync(path.join(danglingSource.root, 'missing'), path.join(danglingSource.legacyDir, 'tasks', 'dangling.json'));
    expect(() => importOrchestrationState(danglingSource.paths, { fromDir: danglingSource.legacyDir })).toThrow(/unsupported symlink/);

    const destinationLink = harness('zigrix-migrate-destination-link-');
    const external = path.join(destinationLink.root, 'external');
    fs.mkdirSync(external);
    fs.rmSync(destinationLink.paths.promptsDir, { recursive: true });
    fs.symlinkSync(external, destinationLink.paths.promptsDir);
    expect(() => importOrchestrationState(destinationLink.paths, { fromDir: destinationLink.legacyDir })).toThrow(/destination promptsDir.*symlink/);
    const destinationRootLink = harness('zigrix-migrate-destination-root-link-');
    const destinationRootExternal = path.join(destinationRootLink.root, 'external-state');
    fs.mkdirSync(destinationRootExternal);
    fs.rmSync(destinationRootLink.paths.baseDir, { recursive: true });
    fs.symlinkSync(destinationRootExternal, destinationRootLink.paths.baseDir);
    expect(() => importOrchestrationState(destinationRootLink.paths, { fromDir: destinationRootLink.legacyDir }))
      .toThrow(/destination baseDir.*symlink/);

    const overlap = harness('zigrix-migrate-overlap-');
    const overlappingPaths = resolvePaths(buildDefaultConfig(path.join(overlap.legacyDir, 'runtime')) as unknown as ZigrixConfig);
    expect(() => importOrchestrationState(overlappingPaths, { fromDir: overlap.legacyDir })).toThrow(/physically overlap/);
    expect(fs.existsSync(overlappingPaths.baseDir)).toBe(false);
  });

  it('recovers a stale lock without deleting its preserved quarantine evidence', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-stale-lock-');
    const lockPath = path.join(paths.locksDir, 'migration-epoch.lock');
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({ pid: 2_147_483_647 }));
    expect(importOrchestrationState(paths, { fromDir: legacyDir }).ok).toBe(true);
    expect(fs.readdirSync(paths.quarantineDir).some((name) => name.startsWith('migration-lock-orphan-'))).toBe(true);
  });

  it('revalidates exact canonical state after the final test hook and before marker commit', () => {
    const { paths, legacyDir } = harness('zigrix-migrate-post-hook-tamper-');
    expect(() => importOrchestrationState(paths, {
      fromDir: legacyDir,
      hooks: {
        beforeAuthorityWrite({ goalPath }) {
          fs.unlinkSync(goalPath);
        },
      },
    })).toThrow(/missing migration destination entries/);
    expect(readAuthorityMarker(paths).state).toBe('legacy');
    expect(listGoalRecords(paths)).toEqual([]);
  });

  it('validates safe normalized provenance paths, lowercase hashes, and one reference per task', () => {
    const fixture = harness('zigrix-migrate-provenance-validation-');
    importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    const goal = listGoalRecords(fixture.paths)[0] as NonNullable<ReturnType<typeof listGoalRecords>[number]>;

    for (const sourcePath of ['../escape.json', '/absolute.json', 'tasks//bad.json', 'tasks\\bad.json', 'C:/bad.json']) {
      const candidate = structuredClone(goal);
      candidate.legacyProvenance[0] = { ...candidate.legacyProvenance[0]!, sourcePath };
      expect(() => validateGoalRecord(candidate)).toThrow(/safe relative POSIX path/);
    }
    const uppercaseHash = structuredClone(goal);
    uppercaseHash.legacyProvenance[0] = {
      ...uppercaseHash.legacyProvenance[0]!,
      sourceHash: uppercaseHash.legacyProvenance[0]!.sourceHash.toUpperCase(),
    };
    expect(() => validateGoalRecord(uppercaseHash)).toThrow(/lowercase SHA-256/);

    const duplicate = structuredClone(goal);
    duplicate.legacyProvenance.push({ ...duplicate.legacyProvenance[0]! });
    expect(() => validateGoalRecord(duplicate)).toThrow(/must not contain duplicates/);
  });
  it('rejects a self-consistent substituted orphan even when all affected hashes are recomputed', () => {
    const fixture = harness('zigrix-migrate-orphan-substitution-');
    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: { afterStageDurable: () => { throw new Error('crash'); } },
    })).toThrow('crash');

    const stage = migrationStages(fixture.paths)[0] as string;
    const manifestPath = path.join(stage, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      projections: Array<{ stagePath: string; destinationPath: string; contentHash: string; size: number }>;
      businessEntries: Array<{ destinationPath: string; contentHash: string }>;
      committedGeneration: string;
    };
    const projection = manifest.projections.find((entry) => entry.destinationPath.endsWith('.md')) as {
      stagePath: string; destinationPath: string; contentHash: string; size: number;
    };
    const projectionPath = path.join(stage, ...projection.stagePath.split('/'));
    const substituted = Buffer.from('# substituted orphan projection\n');
    fs.writeFileSync(projectionPath, substituted);
    projection.contentHash = createHash('sha256').update(substituted).digest('hex');
    projection.size = substituted.byteLength;
    manifest.committedGeneration = manifestCommittedGeneration(manifest);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
      .toThrow(/orphan.*integrity|deterministic migration/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
  });

  it('rejects an intermediate destination symlink introduced after durable staging', () => {
    const fixture = harness('zigrix-migrate-intermediate-link-');
    fs.mkdirSync(path.join(fixture.legacyDir, 'prompts', 'nested'));
    fs.writeFileSync(path.join(fixture.legacyDir, 'prompts', 'nested', 'prompt.md'), '# nested\n');
    const external = path.join(fixture.root, 'external-projections');
    fs.mkdirSync(external);

    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        afterStageDurable() {
          fs.symlinkSync(external, path.join(fixture.paths.promptsDir, 'nested'));
        },
      },
    })).toThrow(/unsupported symlink/);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
  });

  it('fails closed and quarantines when an established canonical report is missing', () => {
    const fixture = harness('zigrix-migrate-report-missing-');
    const imported = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    fs.unlinkSync(imported.reportPath);

    expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
      .toThrow(/corrupt canonical state/);
    expect(fs.existsSync(imported.reportPath)).toBe(false);
    expect(fs.readdirSync(fixture.paths.quarantineDir).some((name) => name.startsWith('corrupt_canonical-'))).toBe(true);
  });

  it('reuses the exact staged cutover and durable report after a pre-marker interruption', () => {
    const fixture = harness('zigrix-migrate-report-pre-marker-');
    let reportPath = '';
    let interrupted = false;
    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        beforeAuthorityWrite(context) {
          reportPath = context.reportPath;
          if (!interrupted) {
            interrupted = true;
            throw new Error('pre-marker interruption');
          }
        },
      },
    })).toThrow(/pre-marker interruption/);
    const reportBytes = fs.readFileSync(reportPath);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');

    const recovered = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    expect(recovered.reportPath).toBe(reportPath);
    expect(recovered.cutover.idempotent).toBe(false);
    expect(fs.readFileSync(reportPath).equals(reportBytes)).toBe(true);
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({
      state: 'canonical',
      marker: { epoch: recovered.epoch, cutoverAt: recovered.cutover.committedAt },
    });
  });

  it('recovers an exact witness-before-marker rollback using the witnessed timestamp', () => {
    const fixture = harness('zigrix-migrate-rollback-witness-recovery-');
    const imported = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    setAuthorityMutationTestHooks({ failTarget: path.basename(fixture.paths.authorityMarkerFile) });
    try {
      expect(() => rollbackMigration(fixture.paths, {
        epoch: imported.epoch,
        expectedAuthorityGeneration: imported.cutover.authorityGeneration,
      })).toThrow(/injected anchored authority rename failure/);
    } finally {
      setAuthorityMutationTestHooks(null);
    }
    const witnessed = JSON.parse(fs.readFileSync(`${fixture.paths.authorityMarkerFile}.witness`, 'utf8')) as {
      marker: { rolledBackAt: string };
    };
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({
      state: 'corrupt_canonical',
      interruptedMarker: { authority: 'legacy', rolledBackAt: witnessed.marker.rolledBackAt },
    });
    const goalPath = path.join(fixture.paths.goalsDir, fs.readdirSync(fixture.paths.goalsDir)[0] as string);
    const goalBytes = fs.readFileSync(goalPath);
    fs.appendFileSync(goalPath, '\n');
    expect(() => rollbackMigration(fixture.paths, {
      epoch: imported.epoch,
      expectedAuthorityGeneration: imported.cutover.authorityGeneration,
    })).toThrow(/rollback_boundary_passed/);
    fs.writeFileSync(goalPath, goalBytes);
    const reportBytes = fs.readFileSync(imported.reportPath);
    fs.appendFileSync(imported.reportPath, '\ntampered report\n');
    expect(() => rollbackMigration(fixture.paths, {
      epoch: imported.epoch,
      expectedAuthorityGeneration: imported.cutover.authorityGeneration,
    })).toThrow(/rollback_boundary_passed.*durable migration report validation/);
    fs.writeFileSync(imported.reportPath, reportBytes);

    rollbackMigration(fixture.paths, {
      epoch: imported.epoch,
      expectedAuthorityGeneration: imported.cutover.authorityGeneration,
    });
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({
      state: 'legacy',
      marker: { rolledBackAt: witnessed.marker.rolledBackAt },
    });
  });

  it('rejects a canonical repeat when the source changes before its final fenced return', () => {
    const fixture = harness('zigrix-migrate-repeat-source-race-');
    importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        beforeCanonicalRepeatReturn() {
          fs.appendFileSync(path.join(fixture.legacyDir, 'index.json'), '\n');
        },
      },
    })).toThrow(/source changed during migration|corrupt canonical state/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('canonical');
  });
  it('quarantines index-only task references instead of omitting them from accounting', () => {
    const fixture = harness('zigrix-migrate-index-only-');
    const indexPath = path.join(fixture.legacyDir, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      statusBuckets: Record<string, string[]>;
      activeTasks: Record<string, unknown>;
    };
    const indexOnlyId = 'DEV-20260713-099';
    index.statusBuckets.OPEN?.push(indexOnlyId);
    index.activeTasks[indexOnlyId] = { status: 'OPEN' };
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);

    expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
      .toThrow(/requires migration review.*DEV-20260713-099.*preserved review evidence/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
    expect(fs.readdirSync(fixture.paths.quarantineDir).some((name) => name.startsWith('migration_review_required-'))).toBe(true);
  });
  it('rejects contradictory statusBuckets and activeTasks entries', () => {
    const fixture = harness('zigrix-migrate-index-inconsistent-');
    const taskId = fixture.taskIds[0] as string;
    const indexPath = path.join(fixture.legacyDir, 'index.json');
    const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as {
      statusBuckets: Record<string, string[]>;
      activeTasks: Record<string, unknown>;
    };
    index.activeTasks[taskId] = { status: 'BLOCKED' };
    fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
      .toThrow(/activeTasks status BLOCKED disagrees with statusBuckets OPEN/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
  });

  it.each(['secondary-metadata', 'event', 'index', 'markdown'] as const)(
    'rejects contradictory simultaneously present %s status',
    (source) => {
      const fixture = harness(`zigrix-migrate-contradiction-${source}-`);
      const taskId = fixture.taskIds[0] as string;
      if (source === 'secondary-metadata') {
        fs.writeFileSync(path.join(fixture.legacyDir, 'tasks', `${taskId}.json`), `${JSON.stringify({
          taskId,
          status: 'BLOCKED',
          title: 'OPEN legacy task',
          description: 'legacy OPEN',
          scale: 'normal',
          createdAt: '2026-07-13T00:00:00.000Z',
          updatedAt: '2026-07-13T00:01:00.000Z',
        })}\n`);
      } else if (source === 'event') {
        const eventsPath = path.join(fixture.legacyDir, 'tasks.jsonl');
        const events = fs.readFileSync(eventsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
        (events.find((event) => event.taskId === taskId) as Record<string, unknown>).status = 'BLOCKED';
        fs.writeFileSync(eventsPath, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
      } else if (source === 'index') {
        const indexPath = path.join(fixture.legacyDir, 'index.json');
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as { statusBuckets: Record<string, string[]> };
        index.statusBuckets.OPEN = [];
        index.statusBuckets.BLOCKED = [...(index.statusBuckets.BLOCKED ?? []), taskId];
        fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
      } else {
        fs.writeFileSync(path.join(fixture.legacyDir, 'tasks', `${taskId}.md`), '# OPEN legacy task\n\n- Status: `BLOCKED`\n');
      }
      expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
        .toThrow(/contradictory legacy sources/);
      expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
    },
  );

  it.each(['deleted', 'tampered'] as const)('validates every manifest-managed projection before rollback when one is %s', (kind) => {
    const fixture = harness(`zigrix-migrate-rollback-complete-set-${kind}-`);
    const imported = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    const projectionPath = path.join(fixture.paths.tasksDir, `${fixture.taskIds[0]}.md`);
    const original = fs.readFileSync(projectionPath);
    if (kind === 'deleted') fs.unlinkSync(projectionPath);
    else fs.appendFileSync(projectionPath, '\ntampered\n');
    expect(() => rollbackMigration(fixture.paths, {
      epoch: imported.epoch,
      expectedAuthorityGeneration: imported.cutover.authorityGeneration,
    })).toThrow(/rollback_boundary_passed.*complete migration destination validation/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('canonical');
    fs.writeFileSync(projectionPath, original);
  });

  it.each(['unchanged', 'changed'] as const)('uses a fresh epoch when re-importing %s source after rollback', (kind) => {
    const fixture = harness(`zigrix-migrate-reimport-${kind}-`);
    const first = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    rollbackMigration(fixture.paths, {
      epoch: first.epoch,
      expectedAuthorityGeneration: first.cutover.authorityGeneration,
    });
    if (kind === 'changed') fs.appendFileSync(path.join(fixture.legacyDir, 'index.json'), '\n');
    const second = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    expect(second.epoch).not.toBe(first.epoch);
    expect(second.reportPath).not.toBe(first.reportPath);
    expect(second.cutover.authorityGeneration).toBe(first.cutover.authorityGeneration + 2);
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({ state: 'canonical', marker: { epoch: second.epoch } });
  });

  it('recovers an exact witness-before-marker canonical cutover with its durable report and destinations', () => {
    const fixture = harness('zigrix-migrate-cutover-witness-recovery-');
    setAuthorityMutationTestHooks({ failTarget: path.basename(fixture.paths.authorityMarkerFile) });
    try {
      expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
        .toThrow(/injected anchored authority rename failure/);
    } finally {
      setAuthorityMutationTestHooks(null);
    }
    const interruptedState = readAuthorityMarker(fixture.paths);
    expect(interruptedState).toMatchObject({
      state: 'corrupt_canonical',
      interruptedMarker: { authority: 'goal-v1', businessMutationGeneration: 0 },
    });
    if (interruptedState.state !== 'corrupt_canonical' || !interruptedState.interruptedMarker) {
      throw new Error('expected interrupted canonical witness');
    }
    const reportPath = path.join(fixture.paths.runsDir, `migration-import-orchestration-${interruptedState.interruptedMarker.epoch}.json`);
    expect(fs.existsSync(reportPath)).toBe(true);
    expect(fs.existsSync(path.join(fixture.paths.tasksDir, `${fixture.taskIds[0]}.meta.json`))).toBe(true);

    const recovered = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    expect(recovered.epoch).toBe(interruptedState.interruptedMarker.epoch);
    expect(recovered.reportPath).toBe(reportPath);
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({
      state: 'canonical',
      marker: { authorityGeneration: interruptedState.interruptedMarker.authorityGeneration },
    });
  });
  it('persists a real transition time once and reuses it across a pre-marker retry', () => {
    const fixture = harness('zigrix-migrate-real-transition-time-');
    const startedAt = Date.now();
    let firstReportPath = '';
    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        beforeAuthorityWrite({ reportPath }) {
          firstReportPath = reportPath;
          throw new Error('stop after staged transition');
        },
      },
    })).toThrow(/stop after staged transition/);
    const stagedReport = JSON.parse(fs.readFileSync(firstReportPath, 'utf8')) as { cutover: { committedAt: string } };
    expect(Date.parse(stagedReport.cutover.committedAt)).toBeGreaterThanOrEqual(startedAt);
    expect(Date.parse(stagedReport.cutover.committedAt)).toBeLessThanOrEqual(Date.now());

    const recovered = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    expect(recovered.cutover.committedAt).toBe(stagedReport.cutover.committedAt);
    const goal = listGoalRecords(fixture.paths)[0];
    expect(goal?.createdAt).toBe(stagedReport.cutover.committedAt);
    expect(goal?.legacyProvenance.every((entry) => entry.importedAt === stagedReport.cutover.committedAt)).toBe(true);
  });

  it('treats explicit empty requiredAgents as contradictory with non-empty markdown agents', () => {
    const fixture = harness('zigrix-migrate-required-agents-conflict-');
    const taskId = fixture.taskIds[0] as string;
    const metadataPath = path.join(fixture.legacyDir, 'tasks', `${taskId}.meta.json`);
    const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
    metadata.requiredAgents = [];
    fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
    fs.writeFileSync(path.join(fixture.legacyDir, 'tasks', `${taskId}.md`), '# OPEN legacy task\n\n- Status: `OPEN`\n- Required agents: qa-main\n');
    expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
      .toThrow(/contradictory legacy sources.*requiredAgents/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
  });

  it.each(['missing', 'tampered'] as const)('blocks normal rollback when its durable report is %s', (kind) => {
    const fixture = harness(`zigrix-migrate-rollback-report-${kind}-`);
    const imported = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    const reportBytes = fs.readFileSync(imported.reportPath);
    if (kind === 'missing') fs.unlinkSync(imported.reportPath);
    else fs.appendFileSync(imported.reportPath, '\ntampered\n');
    expect(() => rollbackMigration(fixture.paths, {
      epoch: imported.epoch,
      expectedAuthorityGeneration: imported.cutover.authorityGeneration,
    })).toThrow(/rollback_boundary_passed.*durable migration report validation/);
    expect(readAuthorityMarker(fixture.paths).state).toBe('canonical');
    fs.writeFileSync(imported.reportPath, reportBytes);
  });

  it('excludes every historically owned epoch across two rollback and re-import cycles', () => {
    const fixture = harness('zigrix-migrate-three-cycles-');
    const epochs: string[] = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      if (cycle > 0) fs.appendFileSync(path.join(fixture.legacyDir, 'index.json'), '\n');
      const imported = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
      epochs.push(imported.epoch);
      if (cycle < 2) {
        rollbackMigration(fixture.paths, {
          epoch: imported.epoch,
          expectedAuthorityGeneration: imported.cutover.authorityGeneration,
        });
      }
    }
    expect(new Set(epochs).size).toBe(3);
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({ state: 'canonical', marker: { epoch: epochs[2] } });
  });
  it.each(['unchanged', 'changed'] as const)(
    'recovers marker-witness interruption during post-rollback re-import with %s source',
    (kind) => {
      const fixture = harness(`zigrix-migrate-post-rollback-witness-${kind}-`);
      const first = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
      rollbackMigration(fixture.paths, {
        epoch: first.epoch,
        expectedAuthorityGeneration: first.cutover.authorityGeneration,
      });
      if (kind === 'changed') fs.appendFileSync(path.join(fixture.legacyDir, 'index.json'), '\n');
      setAuthorityMutationTestHooks({ failTarget: path.basename(fixture.paths.authorityMarkerFile) });
      try {
        expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
          .toThrow(/injected anchored authority rename failure/);
      } finally {
        setAuthorityMutationTestHooks(null);
      }
      const interrupted = readAuthorityMarker(fixture.paths);
      expect(interrupted).toMatchObject({
        state: 'corrupt_canonical',
        interruptedMarker: { authority: 'goal-v1', authorityGeneration: first.cutover.authorityGeneration + 2 },
      });
      if (interrupted.state !== 'corrupt_canonical' || !interrupted.interruptedMarker) {
        throw new Error('expected post-rollback interrupted cutover');
      }
      const recovered = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
      expect(recovered.epoch).toBe(interrupted.interruptedMarker.epoch);
      expect(recovered.epoch).not.toBe(first.epoch);
    },
  );
  it('anchors projection writes to the verified parent during in-flight replacement', () => {
    const fixture = harness('zigrix-migrate-projection-parent-replacement-');
    const originalParent = fixture.paths.promptsDir;
    const movedParent = `${originalParent}-moved`;
    const external = path.join(fixture.root, 'projection-external');
    fs.mkdirSync(external);
    let replaced = false;
    setMigrationMutationTestHook(({ parent }) => {
      if (replaced || path.resolve(parent) !== path.resolve(originalParent)) return;
      replaced = true;
      fs.renameSync(originalParent, movedParent);
      fs.symlinkSync(external, originalParent);
    });
    try {
      expect(() => importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir }))
        .toThrow(/cwd identity mismatch|anchored durable write|symlink/);
    } finally {
      setMigrationMutationTestHook(null);
      if (fs.lstatSync(originalParent).isSymbolicLink()) fs.unlinkSync(originalParent);
      fs.renameSync(movedParent, originalParent);
    }
    expect(replaced).toBe(true);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
  });
  it('holds the global epoch lock across deterministic staging and rejects a concurrent import', () => {
    const fixture = harness('zigrix-migrate-concurrent-staging-');
    let concurrentError = '';
    const imported = importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        afterStageDurable() {
          try {
            importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
          } catch (error) {
            concurrentError = error instanceof Error ? error.message : String(error);
          }
        },
      },
    });
    expect(concurrentError).toMatch(/migration epoch lock is already held/);
    expect(migrationStages(fixture.paths)).toHaveLength(1);
    const intent = JSON.parse(fs.readFileSync(path.join(migrationStages(fixture.paths)[0] as string, 'intent.json'), 'utf8')) as {
      predecessorAuthorityGeneration: number;
      predecessorEpoch: string | null;
    };
    expect(intent).toMatchObject({ predecessorAuthorityGeneration: 0, predecessorEpoch: null });
    expect(readAuthorityMarker(fixture.paths)).toMatchObject({ state: 'canonical', marker: { epoch: imported.epoch } });
  });

  it('binds a post-rollback stage intent to its predecessor generation and epoch', () => {
    const fixture = harness('zigrix-migrate-stage-predecessor-');
    const first = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    const rolledBack = rollbackMigration(fixture.paths, {
      epoch: first.epoch,
      expectedAuthorityGeneration: first.cutover.authorityGeneration,
    });
    const second = importOrchestrationState(fixture.paths, { fromDir: fixture.legacyDir });
    const intent = JSON.parse(fs.readFileSync(
      path.join(fixture.paths.snapshotsDir, `migration-${second.epoch}`, 'intent.json'),
      'utf8',
    )) as { predecessorAuthorityGeneration: number; predecessorEpoch: string | null };
    const manifest = JSON.parse(fs.readFileSync(
      path.join(fixture.paths.snapshotsDir, `migration-${second.epoch}`, 'manifest.json'),
      'utf8',
    )) as { predecessorAuthorityGeneration: number; predecessorEpoch: string | null };
    expect(intent).toEqual(expect.objectContaining({
      predecessorAuthorityGeneration: rolledBack.authorityGeneration,
      predecessorEpoch: first.epoch,
    }));
    expect(manifest).toEqual(expect.objectContaining({
      predecessorAuthorityGeneration: rolledBack.authorityGeneration,
      predecessorEpoch: first.epoch,
    }));
  });
  it('rejects post-staging predecessor intent tampering before any cutover', () => {
    const fixture = harness('zigrix-migrate-predecessor-tamper-');
    let manifestPath = '';
    expect(() => importOrchestrationState(fixture.paths, {
      fromDir: fixture.legacyDir,
      hooks: {
        afterStageDurable(context) {
          manifestPath = context.manifestPath;
          const intentPath = path.join(path.dirname(context.manifestPath), 'intent.json');
          const intent = JSON.parse(fs.readFileSync(intentPath, 'utf8')) as {
            predecessorAuthorityGeneration: number;
            predecessorEpoch: string | null;
          };
          intent.predecessorAuthorityGeneration += 1;
          intent.predecessorEpoch = 'substituted-predecessor';
          fs.writeFileSync(intentPath, `${JSON.stringify(intent, null, 2)}\n`);
        },
      },
    })).toThrow(/staged intent does not match manifest.*predecessor|stage predecessor mismatch/);

    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(readAuthorityMarker(fixture.paths).state).toBe('legacy');
    expect(listGoalRecords(fixture.paths)).toEqual([]);
  });
});

describe('orchestration migration rollback CLI', () => {
  it('requires explicit destructive confirmation without mutating authority', () => {
    const { paths, legacyDir, env } = cliHarness('zigrix-migrate-cli-confirm-');
    const report = importOrchestrationState(paths, { fromDir: legacyDir });
    const authorityBefore = readAuthorityMarker(paths);

    const result = runCli([
      'migrate',
      'rollback-orchestration',
      '--epoch',
      report.epoch,
      '--authority-generation',
      String(report.cutover.authorityGeneration),
      '--json',
    ], env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('refusing to rollback orchestration migration without --yes');
    expect(readAuthorityMarker(paths)).toEqual(authorityBefore);
  });

  it('rejects non-positive, fractional, unsafe, and non-numeric authority generations before mutation', () => {
    const { paths, legacyDir, env } = cliHarness('zigrix-migrate-cli-generation-');
    const report = importOrchestrationState(paths, { fromDir: legacyDir });
    const authorityBefore = readAuthorityMarker(paths);

    for (const generation of ['0', '1.5', '9007199254740992', 'not-a-number']) {
      const result = runCli([
        'migrate',
        'rollback-orchestration',
        '--epoch',
        report.epoch,
        '--authority-generation',
        generation,
        '--yes',
        '--json',
      ], env);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        'invalid --authority-generation: expected a positive safe integer',
      );
      expect(readAuthorityMarker(paths)).toEqual(authorityBefore);
    }
  });

  it('returns the rollback API report as JSON while the rollback boundary is open', () => {
    const { paths, legacyDir, env } = cliHarness('zigrix-migrate-cli-eligible-');
    const importReport = importOrchestrationState(paths, { fromDir: legacyDir });

    const result = runCli([
      'migrate',
      'rollback-orchestration',
      '--epoch',
      importReport.epoch,
      '--authority-generation',
      String(importReport.cutover.authorityGeneration),
      '--yes',
      '--json',
    ], env);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: true,
      action: 'migrate.rollback-orchestration',
      epoch: importReport.epoch,
      authorityGeneration: importReport.cutover.authorityGeneration + 1,
      rollback: {
        eligible: false,
        boundary: 'rolled_back_before_business_mutation',
        preservedCanonicalDiagnostics: true,
      },
    });
    expect(readAuthorityMarker(paths).state).toBe('legacy');
  });

  it('remains roll-forward-only after a canonical business mutation', () => {
    const { paths, legacyDir, env } = cliHarness('zigrix-migrate-cli-boundary-');
    const importReport = importOrchestrationState(paths, { fromDir: legacyDir });
    const mutatedMarker = recordCanonicalBusinessMutation(
      paths,
      importReport.cutover.authorityGeneration,
    );
    const authorityBefore = readAuthorityMarker(paths);

    const result = runCli([
      'migrate',
      'rollback-orchestration',
      '--epoch',
      importReport.epoch,
      '--authority-generation',
      String(mutatedMarker.authorityGeneration),
      '--yes',
      '--json',
    ], env);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/rollback_boundary_passed.*roll forward only/);
    expect(readAuthorityMarker(paths)).toEqual(authorityBefore);
  });
});
