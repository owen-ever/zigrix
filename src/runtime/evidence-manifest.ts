import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { EvidenceReference } from '../state/dispatch-attempts.js';
import type { ZigrixPaths } from '../state/paths.js';
import type { RuntimeTerminalResult } from './adapter.js';

const identitySchema = z.object({
  goalId: z.string().min(1), taskId: z.string().min(1), unitId: z.string().min(1),
  dispatchId: z.string().min(1), dispatchGeneration: z.number().int().positive(),
});
const referenceSchema = z.object({
  evidenceId: z.string().min(1), filePath: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
const manifestSchema = identitySchema.extend({
  schemaVersion: z.literal(1), kind: z.literal('runtime_evidence_manifest'),
  evidenceRefs: z.array(referenceSchema).max(1000),
}).strict();
const evidenceEnvelopeSchema = identitySchema.extend({
  schemaVersion: z.literal(1), kind: z.literal('completion_evidence'), evidenceId: z.string().min(1),
  agentId: z.string().min(1), role: z.enum(['worker', 'qa']),
}).passthrough();

type DispatchIdentity = z.infer<typeof identitySchema>;
export type RuntimeEvidenceResolver = (result: Pick<RuntimeTerminalResult,
  'goalId' | 'taskId' | 'unitId' | 'dispatchId' | 'dispatchGeneration' | 'status'>) => EvidenceReference[];

export class RuntimeEvidencePendingError extends Error {
  constructor(message: string) { super(message); this.name = 'RuntimeEvidencePendingError'; }
}

export function runtimeEvidenceManifestPath(
  paths: Pick<ZigrixPaths, 'evidenceDir'>,
  identity: DispatchIdentity,
): string {
  const key = createHash('sha256').update(JSON.stringify(identitySchema.parse(identity))).digest('hex');
  const root = fs.existsSync(paths.evidenceDir) ? fs.realpathSync(paths.evidenceDir) : path.resolve(paths.evidenceDir);
  return path.join(root, 'runtime-manifests', `${key}.json`);
}

function readEvidenceFile(root: string, filePath: string): Buffer {
  const absolute = path.resolve(filePath);
  const relative = path.relative(root, absolute);
  if (!path.isAbsolute(filePath) || relative === '..' || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative) || fs.realpathSync(absolute) !== absolute
    || !fs.lstatSync(absolute).isFile()) {
    throw new Error('runtime evidence path must be a regular canonical file inside the evidence store');
  }
  const bytes = fs.readFileSync(absolute);
  if (bytes.length > 16_777_216) throw new Error('runtime evidence file exceeds the bounded input size');
  return bytes;
}

/** Ingestion binds existing evidence to execution; only the completion verifier judges QA/DoD. */
export function createRuntimeEvidenceResolver(paths: Pick<ZigrixPaths, 'evidenceDir'>): RuntimeEvidenceResolver {
  return (result) => {
    const identity = identitySchema.parse(result);
    const manifestPath = runtimeEvidenceManifestPath(paths, identity);
    if (!fs.existsSync(manifestPath)) {
      if (result.status === 'succeeded') throw new RuntimeEvidencePendingError('runtime evidence manifest pending');
      return [];
    }
    const root = fs.realpathSync(paths.evidenceDir);
    const manifest = manifestSchema.parse(JSON.parse(readEvidenceFile(root, manifestPath).toString('utf8')));
    if (JSON.stringify(identitySchema.parse(manifest)) !== JSON.stringify(identity)) {
      throw new Error('runtime evidence manifest dispatch identity mismatch');
    }
    if (result.status === 'succeeded' && manifest.evidenceRefs.length === 0) {
      throw new RuntimeEvidencePendingError('runtime evidence references pending');
    }
    const ids = new Set<string>();
    for (const reference of manifest.evidenceRefs) {
      if (ids.has(reference.evidenceId)) throw new Error('duplicate runtime evidence identity');
      ids.add(reference.evidenceId);
      const bytes = readEvidenceFile(root, reference.filePath);
      if (createHash('sha256').update(bytes).digest('hex') !== reference.sha256) {
        throw new Error('runtime evidence hash mismatch');
      }
      const evidence = evidenceEnvelopeSchema.parse(JSON.parse(bytes.toString('utf8')));
      if (evidence.evidenceId !== reference.evidenceId
        || JSON.stringify(identitySchema.parse(evidence)) !== JSON.stringify(identity)) {
        throw new Error('runtime evidence dispatch identity mismatch');
      }
    }
    return manifest.evidenceRefs;
  };
}
