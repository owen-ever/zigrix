import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntimeEvidenceResolver, runtimeEvidenceManifestPath } from '../src/runtime/evidence-manifest.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const identity = { goalId: 'goal', taskId: 'task', unitId: 'unit', dispatchId: 'dispatch', dispatchGeneration: 1 };

function fixture() {
  const evidenceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-runtime-evidence-')));
  roots.push(evidenceDir);
  const paths = { evidenceDir };
  const evidence = { schemaVersion: 1, kind: 'completion_evidence', evidenceId: 'worker-evidence', ...identity,
    agentId: 'worker', role: 'worker', outcome: 'passed', dodItems: ['checked'], requiredTests: ['test'],
    testResults: [{ test: 'test', status: 'passed' }], mappings: [{ dod: 'checked', test: 'test' }] };
  const filePath = path.join(evidenceDir, 'worker.json');
  const bytes = JSON.stringify(evidence);
  fs.writeFileSync(filePath, bytes);
  const reference = { evidenceId: evidence.evidenceId, filePath, sha256: createHash('sha256').update(bytes).digest('hex') };
  const manifest = { schemaVersion: 1, kind: 'runtime_evidence_manifest', ...identity, evidenceRefs: [reference] };
  const manifestPath = runtimeEvidenceManifestPath(paths, identity);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  return { paths, evidence, filePath, reference, manifest, manifestPath };
}

describe('core-owned runtime evidence manifest', () => {
  it('leaves success pending when its manifest is missing', () => {
    const { paths } = fixture();
    expect(() => createRuntimeEvidenceResolver(paths)({ ...identity, status: 'succeeded' })).toThrow(/evidence.*pending/i);
    expect(createRuntimeEvidenceResolver(paths)({ ...identity, status: 'failed' })).toEqual([]);
  });

  it('returns authentic dispatch-bound references without synthesizing QA', () => {
    const { paths, manifestPath, manifest, reference } = fixture();
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(createRuntimeEvidenceResolver(paths)({ ...identity, status: 'succeeded' })).toEqual([reference]);
  });

  it('rejects manifest and evidence generation substitution and byte drift', () => {
    const { paths, manifestPath, manifest, filePath, evidence } = fixture();
    const resolve = createRuntimeEvidenceResolver(paths);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, dispatchGeneration: 2 }));
    expect(() => resolve({ ...identity, status: 'succeeded' })).toThrow(/dispatch/);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(filePath, JSON.stringify({ ...evidence, dispatchGeneration: 2 }));
    expect(() => resolve({ ...identity, status: 'succeeded' })).toThrow(/hash/);
    const bytes = fs.readFileSync(filePath);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, evidenceRefs: [{ ...manifest.evidenceRefs[0], sha256: createHash('sha256').update(bytes).digest('hex') }] }));
    expect(() => resolve({ ...identity, status: 'succeeded' })).toThrow(/dispatch/);
  });

  it('rejects references outside the evidence store and symlink aliases', () => {
    const { paths, manifestPath, manifest, filePath } = fixture();
    const alias = path.join(paths.evidenceDir, 'alias.json');
    fs.symlinkSync(filePath, alias);
    for (const candidate of [alias, path.join(paths.evidenceDir, '..', 'outside.json')]) {
      fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, evidenceRefs: [{ ...manifest.evidenceRefs[0], filePath: candidate }] }));
      expect(() => createRuntimeEvidenceResolver(paths)({ ...identity, status: 'succeeded' })).toThrow();
    }
  });
});
