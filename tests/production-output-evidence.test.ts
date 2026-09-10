import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { ensureBaseState, resolvePaths } from '../src/state/paths.js';
import { createStdoutEvidenceResolver } from '../src/orchestration/local-output-evidence.js';

const roots: string[] = [];
const identity = { goalId: 'goal', taskId: 'task', unitId: 'unit', dispatchId: 'dispatch', dispatchGeneration: 1 };
function setup() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-stdout-evidence-'));
  roots.push(root);
  const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'state'))));
  ensureBaseState(paths);
  return { paths, resolve: createStdoutEvidenceResolver(paths) };
}
function output(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ schemaVersion: 1, kind: 'completion_evidence', evidenceId: 'evidence', ...identity,
    agentId: 'worker', role: 'worker', outcome: 'failed', dodItems: ['raw-dod'], requiredTests: ['check'],
    testResults: [{ test: 'check', status: 'failed' }], mappings: [{ dod: 'raw-dod', test: 'check' }], ...overrides }, null, 3) + '\n';
}
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('worker-authored stdout evidence ingestion', () => {
  it('preserves exact bytes and failed evidence instead of synthesizing a pass from exit success', () => {
    const { paths, resolve } = setup();
    const stdout = output();
    const result = { ...identity, status: 'succeeded' as const, stdout, stdoutTruncated: false };
    const references = resolve(result);
    expect(references).toHaveLength(1);
    expect(fs.readFileSync(references[0].filePath, 'utf8')).toBe(stdout);
    expect(references[0].sha256).toBe(createHash('sha256').update(stdout).digest('hex'));
    expect(JSON.parse(fs.readFileSync(references[0].filePath, 'utf8')).outcome).toBe('failed');
    expect(resolve(result)).toEqual(references);
    expect(fs.readdirSync(paths.goalsDir)).toEqual([]);
    expect(fs.readdirSync(paths.dispatchAttemptsDir)).toEqual([]);
  });
  it.each([
    { stdout: output({ dispatchGeneration: 2 }), stdoutTruncated: false },
    { stdout: output({ schemaVersion: 99 }), stdoutTruncated: false },
    { stdout: output(), stdoutTruncated: true },
    { stdout: '{', stdoutTruncated: false },
  ])('rejects invalid or truncated producer output before publishing evidence', (report) => {
    const { paths, resolve } = setup();
    expect(() => resolve({ ...identity, status: 'succeeded' as const, ...report })).toThrow();
    expect(fs.readdirSync(paths.evidenceDir)).toEqual([]);
  });
});
