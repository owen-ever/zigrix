import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { appendRoomEvent, readRoomEvents, type RoomEventPhase } from '../src/state/room-events.js';
import { adoptRoomManifest, writeRoomManifest } from '../src/runtime/rooms/manifest.js';

const cleanups: string[] = [];

afterEach(() => {
  for (const target of cleanups.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

function setup(): string {
  const baseDir = fs.mkdtempSync('/tmp/zigrix-room-events-');
  cleanups.push(baseDir);
  return baseDir;
}

function event(overrides: Partial<Parameters<typeof appendRoomEvent>[1]> = {}) {
  return {
    roomId: 'room-a',
    taskId: 'TASK-20260730-001',
    leaseEpoch: 1,
    phase: 'ROOM_CREATED' as const,
    payload: { project: 'shared-checkout', writerLease: 'demo-writer' },
    ...overrides,
  };
}

function seedManifest(baseDir: string, roomId = 'room-a', taskId = 'TASK-20260730-001', leaseEpoch = 1): void {
  writeRoomManifest(baseDir, { schemaVersion: 1, roomId, taskId, leaseEpoch });
}

const concurrentSteps: Array<{ phase: RoomEventPhase; payload: Record<string, unknown> }> = [
  { phase: 'ORCHESTRATOR_SESSION', payload: { provider: 'codex', role: 'orchestrator', sessionOrdinal: 1 } },
  { phase: 'TASK_BOUND', payload: { bindingEpoch: 1 } },
  { phase: 'TASK_STARTED', payload: { revision: 1 } },
  { phase: 'WORKER_PREPARED', payload: { revision: 2, unitId: 'unit-1', assignmentEpoch: 1 } },
  { phase: 'WORKER_SPAWNED', payload: { revision: 2, unitId: 'unit-1', assignmentEpoch: 1 } },
  { phase: 'WORKER_REGISTERED', payload: { revision: 3, unitId: 'unit-1', assignmentEpoch: 1 } },
  { phase: 'UNIT_SUBMITTED', payload: { revision: 4, unitId: 'unit-1', assignmentEpoch: 1 } },
  { phase: 'UNIT_APPROVED', payload: { revision: 5, unitId: 'unit-1', assignmentEpoch: 1 } },
];

describe('room events', () => {
  it('appends and reads a monotonic typed room lifecycle', () => {
    const baseDir = setup();
    seedManifest(baseDir);
    const first = appendRoomEvent(baseDir, event());
    const second = appendRoomEvent(baseDir, event(concurrentSteps[0]));

    expect(first).toMatchObject({ schemaVersion: 1, seq: 1, phase: 'ROOM_CREATED' });
    expect(second).toMatchObject({ schemaVersion: 1, seq: 2, phase: 'ORCHESTRATOR_SESSION' });
    expect(readRoomEvents(baseDir, 'room-a')).toEqual([first, second]);
  });

  it('serializes concurrent child-process writers into the legal lifecycle order', async () => {
    const baseDir = setup();
    seedManifest(baseDir);
    appendRoomEvent(baseDir, event());
    const barrier = path.join(baseDir, 'appenders.start');
    const childScript = `
      import fs from 'node:fs';
      import { appendRoomEvent } from './src/state/room-events.ts';
      const [baseDir, specJson, barrier] = process.argv.slice(1);
      const spec = JSON.parse(specJson);
      process.stdout.write('ready\\n');
      while (!fs.existsSync(barrier)) await new Promise((resolve) => setTimeout(resolve, 2));
      const deadline = Date.now() + 5000;
      for (;;) {
        try {
          appendRoomEvent(baseDir, {
            roomId: 'room-a', taskId: 'TASK-20260730-001', leaseEpoch: 1,
            phase: spec.phase, payload: spec.payload,
          });
          break;
        } catch (error) {
          if (!String(error.message).includes('Illegal room lifecycle transition') || Date.now() >= deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      }
    `;
    const children = concurrentSteps.map((step) => spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', childScript, baseDir, JSON.stringify(step), barrier],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    ));

    try {
      await Promise.all(children.map((child) => new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('child writer readiness timed out')), 10_000);
        child.once('error', reject);
        child.stdout.once('data', (chunk) => {
          clearTimeout(timeout);
          if (String(chunk).includes('ready')) resolve();
          else reject(new Error(`unexpected child readiness: ${String(chunk)}`));
        });
      })));
      const exits = children.map((child) => new Promise<void>((resolve, reject) => {
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', reject);
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`child writer exited ${code}: ${stderr}`)));
      }));
      fs.writeFileSync(barrier, 'go');
      await Promise.all(exits);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    }

    const events = readRoomEvents(baseDir, 'room-a');
    expect(events.map((entry) => entry.seq)).toEqual(Array.from({ length: 9 }, (_, index) => index + 1));
    expect(events.map((entry) => entry.phase)).toEqual(['ROOM_CREATED', ...concurrentSteps.map((step) => step.phase)]);
  });

  it('fails closed for torn or corrupt logs', () => {
    const baseDir = setup();
    seedManifest(baseDir);
    appendRoomEvent(baseDir, event());
    const eventsFile = path.join(baseDir, 'rooms', 'room-a', 'events.jsonl');
    fs.appendFileSync(eventsFile, '{"broken"');
    expect(() => readRoomEvents(baseDir, 'room-a')).toThrow(/corrupt/i);

    const corruptBaseDir = setup();
    seedManifest(corruptBaseDir);
    appendRoomEvent(corruptBaseDir, event());
    fs.appendFileSync(path.join(corruptBaseDir, 'rooms', 'room-a', 'events.jsonl'), '{"broken"}\n');
    expect(() => readRoomEvents(corruptBaseDir, 'room-a')).toThrow(/corrupt/i);
  });
  it('rejects forged room event envelope fields and noncanonical timestamps', () => {
    for (const changes of [{ extra: true }, { ts: '2026-01-01T00:00:00Z' }]) {
      const baseDir = setup();
      seedManifest(baseDir);
      appendRoomEvent(baseDir, event());
      const eventsFile = path.join(baseDir, 'rooms', 'room-a', 'events.jsonl');
      const row = JSON.parse(fs.readFileSync(eventsFile, 'utf8'));
      fs.writeFileSync(eventsFile, `${JSON.stringify({ ...row, ...changes })}\n`);
      expect(() => readRoomEvents(baseDir, 'room-a')).toThrow(/Invalid room event timestamp|Invalid room event at sequence/i);
    }
  });

  it('refuses room event appends that would exceed the readable log capacity', () => {
    const baseDir = setup();
    const taskId = `TASK-${'x'.repeat(250 * 1024)}`;
    seedManifest(baseDir, 'room-a', taskId);
    appendRoomEvent(baseDir, event({ taskId }));
    const eventsFile = path.join(baseDir, 'rooms', 'room-a', 'events.jsonl');
    const before = fs.readFileSync(eventsFile);

    expect(() => appendRoomEvent(baseDir, event({
      taskId,
      phase: 'ROOM_BLOCKED',
      payload: { stage: 'pre_bind', reason: 'capacity', provider: 'codex' },
    }))).toThrow(/read limit/i);
    expect(fs.readFileSync(eventsFile)).toEqual(before);
    expect(readRoomEvents(baseDir, 'room-a')).toHaveLength(1);
  });

  it('fails closed for sequence, task identity, lease, and lifecycle mismatches', () => {
    const baseDir = setup();
    seedManifest(baseDir);
    appendRoomEvent(baseDir, event());
    expect(() => appendRoomEvent(baseDir, event({ taskId: 'TASK-OTHER' }))).toThrow(/identity/i);
    expect(() => appendRoomEvent(baseDir, event({ leaseEpoch: 2, ...concurrentSteps[0] }))).toThrow(/lease epoch/i);
    expect(() => appendRoomEvent(baseDir, event({ phase: 'TASK_REPORTED', payload: { revision: 1 } }))).toThrow(/lifecycle/i);

    const terminalBase = setup();
    seedManifest(terminalBase);
    appendRoomEvent(terminalBase, event());
    appendRoomEvent(terminalBase, event({
      phase: 'ROOM_BLOCKED',
      payload: { stage: 'pre_bind', reason: 'provider_auth', provider: 'codex' },
    }));
    expect(() => appendRoomEvent(terminalBase, event({ phase: 'ROOM_FAILED', payload: { stage: 'runtime', code: 'failed' } })))
      .toThrow(/lifecycle/i);

    const gapBaseDir = setup();
    seedManifest(gapBaseDir);
    appendRoomEvent(gapBaseDir, event());
    fs.appendFileSync(path.join(gapBaseDir, 'rooms', 'room-a', 'events.jsonl'), `${JSON.stringify({
      operationalVersion: 1,
      recordType: 'operational',
      roomSchemaVersion: 1,
      roomId: 'room-a',
      taskId: 'TASK-20260730-001',
      seq: 3,
      leaseEpoch: 1,
      event: 'ORCHESTRATOR_SESSION',
      ts: new Date().toISOString(),
      payload: concurrentSteps[0]?.payload,
    })}\n`);
    expect(() => readRoomEvents(gapBaseDir, 'room-a')).toThrow(/sequence/i);
  });

  it('fences stale writers after adoption and records a controlled epoch rollover', () => {
    const baseDir = setup();
    seedManifest(baseDir);
    appendRoomEvent(baseDir, event());
    expect(adoptRoomManifest(baseDir, 'room-a')).toMatchObject({ leaseEpoch: 2 });

    expect(() => appendRoomEvent(baseDir, event(concurrentSteps[0]))).toThrow(/lease epoch/i);
    const adopted = appendRoomEvent(baseDir, event({
      leaseEpoch: 2,
      phase: 'ROOM_ADOPTED',
      payload: { previousLeaseEpoch: 1 },
    }));
    expect(adopted).toMatchObject({ seq: 2, leaseEpoch: 2, phase: 'ROOM_ADOPTED' });
  });

  it('rejects a higher-epoch attempt to retarget a room to another task', () => {
    const baseDir = setup();
    seedManifest(baseDir);
    const manifestPath = path.join(baseDir, 'rooms', 'room-a', 'manifest.json');
    const before = fs.readFileSync(manifestPath);

    expect(() => writeRoomManifest(baseDir, {
      schemaVersion: 1,
      roomId: 'room-a',
      taskId: 'TASK-OTHER',
      leaseEpoch: 2,
    })).toThrow(/identity is immutable/i);
    expect(fs.readFileSync(manifestPath)).toEqual(before);
  });

  it('rejects unsafe room IDs and symlinked room or event paths', () => {
    const baseDir = setup();
    for (const roomId of ['.', '..', '../escape', 'nested/room', 'bad\u0000room']) {
      expect(() => appendRoomEvent(baseDir, event({ roomId }))).toThrow(/roomId/i);
    }

    const outside = fs.mkdtempSync('/tmp/zigrix-room-events-outside-');
    cleanups.push(outside);
    fs.mkdirSync(path.join(baseDir, 'rooms'), { recursive: true });
    fs.symlinkSync(outside, path.join(baseDir, 'rooms', 'room-link'));
    expect(() => readRoomEvents(baseDir, 'room-link')).toThrow(/unsafe/i);

    // The room must carry authority before the symlinked event path becomes reachable.
    writeRoomManifest(baseDir, { schemaVersion: 1, roomId: 'room-a', taskId: 'TASK-A', leaseEpoch: 1 });
    fs.symlinkSync(path.join(outside, 'events.jsonl'), path.join(baseDir, 'rooms', 'room-a', 'events.jsonl'));
    expect(() => readRoomEvents(baseDir, 'room-a')).toThrow(/unsafe/i);
  });

  it('accepts only canonical phase payloads and rejects hidden or oversized data', () => {
    const baseDir = setup();
    for (const payload of [
      { projectDir: '/project', writerLease: 'demo-writer', sessionKey: 'secret' },
      { projectDir: '/project', writerLease: 'demo-writer', cookie: 'secret' },
      { projectDir: '/project', writerLease: 'demo-writer', privateKey: 'secret' },
      { projectDir: '/project', writerLease: 'demo-writer', jwt: 'secret' },
    ]) {
      expect(() => appendRoomEvent(baseDir, event({ payload }))).toThrow(/payload fields/i);
    }
    const hidden = { project: 'shared-checkout', writerLease: 'demo-writer' };
    Object.defineProperty(hidden, 'toJSON', { value: () => ({ token: 'secret' }), enumerable: false });
    expect(() => appendRoomEvent(baseDir, event({ payload: hidden }))).toThrow(/hidden fields/i);
    expect(() => appendRoomEvent(baseDir, event({
      payload: { project: 'x'.repeat(32 * 1024), writerLease: 'demo-writer' },
    }))).toThrow(/32 KiB/i);
  });
});
