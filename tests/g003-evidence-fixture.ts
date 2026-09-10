import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterDispatchHandle } from '../src/runtime/adapter.js';
import { runtimeEvidenceManifestPath } from '../src/runtime/evidence-manifest.js';
import type { ZigrixPaths } from '../src/state/paths.js';

export function writeRuntimeEvidenceFixture(paths: ZigrixPaths, handle: AdapterDispatchHandle): void {
  const identity = { goalId: handle.goalId, taskId: handle.taskId, unitId: handle.unitId,
    dispatchId: handle.dispatchId, dispatchGeneration: handle.dispatchGeneration };
  const evidenceId = `worker-${handle.dispatchId}`;
  const content = JSON.stringify({ schemaVersion: 1, kind: 'completion_evidence', evidenceId, ...identity,
    agentId: 'worker-1', role: 'worker', outcome: 'passed', dodItems: ['Runtime result is durable'],
    requiredTests: ['runtime integration'], testResults: [{ test: 'runtime integration', status: 'passed' }],
    mappings: [{ dod: 'Runtime result is durable', test: 'runtime integration' }] });
  const root = fs.realpathSync(paths.evidenceDir);
  const filePath = path.join(root, `${createHash('sha256').update(evidenceId).digest('hex')}.json`);
  fs.writeFileSync(filePath, content);
  const manifestPath = runtimeEvidenceManifestPath(paths, identity);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, kind: 'runtime_evidence_manifest', ...identity,
    evidenceRefs: [{ evidenceId, filePath, sha256: createHash('sha256').update(content).digest('hex') }] }));
}
