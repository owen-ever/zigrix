import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { defaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { writeRoomManifest } from '../src/runtime/rooms/manifest.js';
import { ensureRoomCreated } from '../src/state/room-events.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanups: string[] = [];
afterEach(() => { for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true }); });

/** Writes a runtime home the built CLI will resolve, plus two rooms on distinct tasks. */
function setup() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-rooms-cli-'));
  cleanups.push(home);
  const baseDir = path.join(home, '.zigrix');
  const config = zigrixConfigSchema.parse({
    ...structuredClone(defaultConfig),
    paths: {
      baseDir,
      tasksDir: path.join(baseDir, 'tasks'),
      evidenceDir: path.join(baseDir, 'evidence'),
      promptsDir: path.join(baseDir, 'prompts'),
      eventsFile: path.join(baseDir, 'tasks.jsonl'),
      indexFile: path.join(baseDir, 'index.json'),
      runsDir: path.join(baseDir, 'runs'),
      rulesDir: path.join(baseDir, 'rules'),
    },
  });
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(home, 'zigrix.config.json'), `${JSON.stringify(config, null, 2)}\n`);
  for (const [roomId, taskId] of [['room-alpha', 'TASK-A'], ['room-beta', 'TASK-B']] as const) {
    writeRoomManifest(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 });
    ensureRoomCreated(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch: 1 }, { project: 'redacted', writerLease: 'writer' });
  }
  return { home, baseDir };
}

/** Snapshots every byte under the runtime base dir so a "read" that writes is caught. */
function snapshot(baseDir: string): Map<string, string> {
  const result = new Map<string, string>();
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else result.set(target, fs.readFileSync(target).toString('base64'));
    }
  };
  if (fs.existsSync(baseDir)) visit(baseDir);
  return result;
}

function runCli(home: string, args: readonly string[]) {
  return spawnSync(process.execPath, [path.join(repoRoot, 'dist/index.js'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, HOME: home, ZIGRIX_HOME: home },
  });
}

describe('runtime rooms CLI', () => {
  it('summarizes every room as one JSON value on stdout and filters by task', () => {
    const { home } = setup();

    const all = runCli(home, ['runtime', 'rooms', '--json']);
    expect(all.status).toBe(0);
    const summary = JSON.parse(all.stdout) as { generatedAt: string; truncated: boolean; rows: Array<{ roomId: string; taskId: string }> };
    expect(summary.truncated).toBe(false);
    expect(typeof summary.generatedAt).toBe('string');
    expect(summary.rows.map((row) => row.roomId)).toEqual(['room-alpha', 'room-beta']);

    const scoped = runCli(home, ['runtime', 'rooms', '--task-id', 'TASK-A', '--json']);
    expect(scoped.status).toBe(0);
    const scopedRows = (JSON.parse(scoped.stdout) as { rows: Array<{ roomId: string; taskId: string }> }).rows;
    expect(scopedRows.map((row) => row.roomId)).toEqual(['room-alpha']);
    expect(scopedRows.every((row) => row.taskId === 'TASK-A')).toBe(true);
  });

  it('signals truncation instead of silently dropping rows and rejects an out-of-range limit', () => {
    const { home } = setup();

    const limited = runCli(home, ['runtime', 'rooms', '--limit', '1', '--json']);
    expect(limited.status).toBe(0);
    const summary = JSON.parse(limited.stdout) as { truncated: boolean; rows: unknown[] };
    expect(summary.rows).toHaveLength(1);
    expect(summary.truncated).toBe(true);

    const rejected = runCli(home, ['runtime', 'rooms', '--limit', '0', '--json']);
    expect(rejected.status).not.toBe(0);
  });

  it('reports an unknown task as an empty result without disclosing other rooms', () => {
    const { home } = setup();

    const missing = runCli(home, ['runtime', 'rooms', '--task-id', 'TASK-MISSING', '--json']);
    expect(missing.status).toBe(0);
    const summary = JSON.parse(missing.stdout) as { rows: unknown[]; truncated: boolean };
    expect(summary.rows).toEqual([]);
    expect(summary.truncated).toBe(false);
    expect(missing.stdout).not.toContain('room-alpha');
  });

  it('never mutates durable state and reports a pre-existing corrupt room as a diagnostic', () => {
    const { home, baseDir } = setup();
    // Corruption must exist BEFORE the command runs: a leader-electing read would
    // adopt rooms and bump every lease, and would abort on this manifest.
    const corrupt = path.join(baseDir, 'rooms', 'room-corrupt');
    fs.mkdirSync(corrupt, { recursive: true });
    fs.writeFileSync(path.join(corrupt, 'manifest.json'), '{ not valid json');
    const before = snapshot(baseDir);

    const listed = runCli(home, ['runtime', 'rooms', '--json']);
    expect(listed.status).toBe(0);
    const rows = (JSON.parse(listed.stdout) as { rows: Array<{ roomId: string; diagnostic?: string }> }).rows;
    expect(rows.find((row) => row.roomId === 'room-corrupt')?.diagnostic).toBe('manifest_invalid');
    expect(rows.filter((row) => row.diagnostic === undefined).map((row) => row.roomId)).toEqual(['room-alpha', 'room-beta']);

    expect(snapshot(baseDir)).toEqual(before);
  });
});
