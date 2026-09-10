import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { expectRecord, expectString, withCanonicalStoreLock } from '../state/control-plane-schema.js';
import type { ZigrixPaths } from '../state/paths.js';
import { createRuntimeEvidenceResolver, runtimeEvidenceManifestPath, type RuntimeEvidenceResolver } from '../runtime/evidence-manifest.js';

function publish(file: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    if (fs.lstatSync(file).isSymbolicLink() || !fs.readFileSync(file).equals(bytes)) throw new Error('immutable runtime evidence changed');
    return;
  }
  const temporary = file + '.' + randomUUID() + '.tmp';
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  fs.renameSync(temporary, file);
  const directory = fs.openSync(path.dirname(file), 'r');
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

/** Ingests a worker-authored JSON report verbatim; never derives QA or passing tests from exit status. */
export function createStdoutEvidenceResolver(paths: ZigrixPaths): RuntimeEvidenceResolver {
  const resolve = createRuntimeEvidenceResolver(paths);
  return (result) => {
    if (result.status !== 'succeeded') return resolve(result);
    const runtime = expectRecord(result, 'runtime result');
    if (runtime.stdoutTruncated !== false) throw new Error('truncated worker evidence is not admissible');
    const bytes = Buffer.from(expectString(runtime.stdout, 'worker evidence stdout'), 'utf8');
    const evidence = expectRecord(JSON.parse(bytes.toString('utf8')), 'worker evidence');
    if (evidence.schemaVersion !== 1 || evidence.kind !== 'completion_evidence') throw new Error('worker stdout is not completion evidence');
    const identity = { goalId: result.goalId, taskId: result.taskId, unitId: result.unitId,
      dispatchId: result.dispatchId, dispatchGeneration: result.dispatchGeneration };
    for (const [key, value] of Object.entries(identity)) {
      if (evidence[key] !== value) throw new Error('worker stdout evidence belongs to another dispatch');
    }
    const evidenceId = expectString(evidence.evidenceId, 'worker evidenceId');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const filePath = path.join(fs.realpathSync(paths.evidenceDir), 'stdout-' + sha256 + '.json');
    const manifest = { schemaVersion: 1, kind: 'runtime_evidence_manifest', ...identity, evidenceRefs: [{ evidenceId, filePath, sha256 }] };
    const manifestPath = runtimeEvidenceManifestPath(paths, identity);
    withCanonicalStoreLock(path.join(paths.locksDir, 'stdout-evidence-' + createHash('sha256').update(manifestPath).digest('hex') + '.lock'), () => {
      publish(filePath, bytes);
      publish(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
    });
    return resolve(result);
  };
}
