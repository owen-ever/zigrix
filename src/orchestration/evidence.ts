import fs from 'node:fs';
import path from 'node:path';

import { readAcceptedEvidence } from '../state/task-evidence-store.js';
import { type ZigrixPaths, ensureBaseState } from '../state/paths.js';
import { readTaskMetadata } from '../state/task-store.js';
import { completeWorker } from './worker.js';

export type VerificationMapping = {
  dod: string;
  test: string;
};

function readTranscript(transcriptPath: string, limit = 40): Array<Record<string, unknown>> {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];
  return fs.readFileSync(transcriptPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-limit)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function extractEvidence(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  let lastAssistant: unknown = null;
  const toolResults: unknown[] = [];
  for (const row of rows) {
    if (row.role === 'assistant' && row.content) lastAssistant = row.content;
    if (row.role === 'toolResult') toolResults.push(row.content);
  }
  return { lastAssistant, toolResults: toolResults.slice(-3) };
}

function sanitizeVerificationMapping(mapping: VerificationMapping): VerificationMapping | null {
  const dod = mapping.dod.trim();
  const test = mapping.test.trim();
  return dod && test ? { dod, test } : null;
}

function collectVerificationMappings(evidence: Record<string, unknown>): VerificationMapping[] {
  const verification = evidence.verification;
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) return [];
  const rawMappings = (verification as Record<string, unknown>).mappings;
  if (!Array.isArray(rawMappings)) return [];
  return rawMappings.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const sanitized = sanitizeVerificationMapping({
      dod: typeof row.dod === 'string' ? row.dod : '',
      test: typeof row.test === 'string' ? row.test : '',
    });
    return sanitized ? [sanitized] : [];
  });
}

export function collectEvidence(paths: ZigrixPaths, params: {
  taskId: string;
  agentId: string;
  runId?: string;
  unitId?: string;
  assignmentEpoch?: number;
  sessionKey?: string;
  sessionId?: string;
  transcript?: string;
  summary?: string;
  toolResults?: string[];
  notes?: string;
  dodItems?: string[];
  testCases?: string[];
  verificationMappings?: VerificationMapping[];
  limit?: number;
  expectedRevision?: number;
  commandId?: string;
}): Record<string, unknown> | null {
  ensureBaseState(paths);
  if (!readTaskMetadata(paths, params.taskId)) return null;

  const transcriptRows = params.transcript
    ? readTranscript(path.resolve(params.transcript), params.limit ?? 40)
    : [];
  const extracted = extractEvidence(transcriptRows);
  if (params.summary) {
    extracted.summary = params.summary;
    extracted.lastAssistant = params.summary;
  }
  if (params.toolResults?.length) extracted.toolResults = [...params.toolResults];
  if (params.notes) extracted.notes = params.notes;

  const dodItems = (params.dodItems ?? []).map((item) => item.trim()).filter(Boolean);
  const testCases = (params.testCases ?? []).map((item) => item.trim()).filter(Boolean);
  const verificationMappings = (params.verificationMappings ?? [])
    .map(sanitizeVerificationMapping)
    .filter((mapping): mapping is VerificationMapping => mapping !== null);
  if (dodItems.length || testCases.length || verificationMappings.length) {
    extracted.verification = { dodItems, testCases, mappings: verificationMappings };
  }

  const transcriptPath = params.transcript ? path.resolve(params.transcript) : null;
  return completeWorker(paths, {
    taskId: params.taskId,
    agentId: params.agentId,
    sessionKey: params.sessionKey ?? '',
    sessionId: params.sessionId,
    runId: params.runId ?? '',
    unitId: params.unitId,
    assignmentEpoch: params.assignmentEpoch,
    evidence: {
      schemaVersion: 1,
      agentId: params.agentId,
      unitId: params.unitId ?? null,
      runId: params.runId ?? '',
      sessionKey: params.sessionKey ?? null,
      sessionId: params.sessionId ?? null,
      transcriptPath,
      evidence: extracted,
    },
    expectedRevision: params.expectedRevision,
    commandId: params.commandId,
  });
}

export function mergeEvidence(paths: ZigrixPaths, params: {
  taskId: string;
  requiredAgents?: string[];
  requireQa?: boolean;
  qaAgentId?: string;
}): Record<string, unknown> | null {
  const snapshot = readTaskMetadata(paths, params.taskId);
  if (!snapshot) return null;

  const missingUnits = snapshot.units
    .filter((unit) => unit.state !== 'DONE' || !unit.acceptedSubmissionId)
    .map((unit) => ({ id: unit.id, title: unit.title, state: unit.state, owner: unit.owner }));
  const accepted = missingUnits.length === 0 && snapshot.units.length > 0
    ? readAcceptedEvidence(paths, snapshot)
    : [];
  const identityDiagnostics: Array<Record<string, unknown>> = [];
  const items = accepted.map(({ unitId, submission, artifact }) => {
    const payload = artifact.payload && typeof artifact.payload === 'object' && !Array.isArray(artifact.payload)
      ? artifact.payload as Record<string, unknown>
      : {};
    const unit = snapshot.units.find((candidate) => candidate.id === unitId);
    const assignment = unit?.assignments.find((candidate) => candidate.epoch === submission.assignmentEpoch);
    const agentId = assignment?.agentId ?? '';
    if (!assignment) {
      identityDiagnostics.push({
        unitId,
        submissionId: submission.id,
        assignmentEpoch: submission.assignmentEpoch,
        issue: 'accepted submission has no stored assignment binding',
      });
    } else if (typeof payload.agentId === 'string' && payload.agentId !== assignment.agentId) {
      identityDiagnostics.push({
        unitId,
        submissionId: submission.id,
        assignmentEpoch: submission.assignmentEpoch,
        issue: 'payload agentId differs from stored assignment binding',
        payloadAgentId: payload.agentId,
        storedAgentId: assignment.agentId,
      });
    }
    return {
      agentId,
      unitId,
      submissionId: submission.id,
      assignmentEpoch: submission.assignmentEpoch,
      digest: submission.digest,
      artifactPath: submission.artifactPath,
      evidence: payload.evidence && typeof payload.evidence === 'object' ? payload.evidence : payload,
    };
  });
  const presentAgents = [...new Set(items.map((item) => item.agentId).filter(Boolean))].sort();
  const requiredAgents = [...new Set(
    params.requiredAgents?.length ? params.requiredAgents : snapshot.requiredAgents,
  )].sort();
  const missingAgents = requiredAgents.filter((agentId) => !presentAgents.includes(agentId));
  const qaAgentId = params.qaAgentId?.trim() || null;
  const qaPresent = qaAgentId !== null && presentAgents.includes(qaAgentId);
  const qaVerificationMappings = qaAgentId
    ? items
      .filter((item) => item.agentId === qaAgentId)
      .flatMap((item) => collectVerificationMappings(item.evidence as Record<string, unknown>))
    : [];
  const qaVerification = {
    required: Boolean(params.requireQa),
    mappingCount: qaVerificationMappings.length,
    mappings: qaVerificationMappings,
    complete: !(params.requireQa ?? false) ||
      (qaAgentId !== null && qaPresent && qaVerificationMappings.length > 0),
  };
  const complete = snapshot.units.length > 0 &&
    missingUnits.length === 0 &&
    missingAgents.length === 0 &&
    identityDiagnostics.every((diagnostic) => diagnostic.issue !== 'accepted submission has no stored assignment binding') &&
    qaVerification.complete;
  const merged = {
    schemaVersion: 1,
    derivedAt: new Date().toISOString(),
    taskId: params.taskId,
    revision: snapshot.revision,
    requiredAgents,
    presentAgents,
    missingAgents,
    missingUnits,
    qaAgentId,
    qaPresent,
    qaVerification,
    identityDiagnostics,
    complete,
    items,
  };

  const taskDir = path.join(paths.evidenceDir, params.taskId);
  fs.mkdirSync(taskDir, { recursive: true });
  const outPath = path.join(taskDir, '_merged.json');
  fs.writeFileSync(outPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return {
    ok: true,
    taskId: params.taskId,
    complete,
    missingAgents,
    missingUnits,
    qaAgentId,
    qaPresent,
    qaVerificationComplete: qaVerification.complete,
    qaVerificationMappingCount: qaVerification.mappingCount,
    identityDiagnostics,
    mergedPath: outPath,
    revision: snapshot.revision,
  };
}