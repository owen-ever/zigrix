import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  type DispatchAttemptRecord,
  type DispatchResult,
  type EvidenceReference,
  listDispatchAttemptRecords,
} from './dispatch-attempts.js';
import { type ExecutionPlanBinding, readGoalRecord } from './goals.js';
import { type ZigrixPaths } from './paths.js';
import { listTasks, type ExecutionUnit, type ZigrixTask } from './tasks.js';
import { readTaskExecutionPlan, type TaskExecutionPlan } from './task-plans.js';

type JsonRecordRead =
  | { status: 'present'; value: Record<string, unknown> }
  | { status: 'missing' }
  | { status: 'invalid'; detail: string };

function readJsonRecord(filePath: string): JsonRecordRead {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', detail: `${filePath}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'invalid', detail: `${filePath}: expected a JSON object` };
    }
    return { status: 'present', value: parsed as Record<string, unknown> };
  } catch (error) {
    return {
      status: 'invalid',
      detail: `${filePath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function sortedStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).sort() : [];
}

function sameStringArray(left: string[], right: string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

type VerificationMapping = { dod: string; test: string };

function parseVerificationMappings(source: unknown): VerificationMapping[] {
  if (!Array.isArray(source)) return [];
  return source.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const mapping = item as Record<string, unknown>;
    const dod = typeof mapping.dod === 'string' ? mapping.dod.trim() : '';
    const test = typeof mapping.test === 'string' ? mapping.test.trim() : '';
    return dod && test ? [{ dod, test }] : [];
  });
}

function legacyVerificationMappings(value: unknown): VerificationMapping[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const nestedEvidence = record.evidence;
  const nestedVerification = nestedEvidence && typeof nestedEvidence === 'object' && !Array.isArray(nestedEvidence)
    ? (nestedEvidence as Record<string, unknown>).verification
    : undefined;
  const source = Array.isArray(record.mappings)
    ? record.mappings
    : nestedVerification && typeof nestedVerification === 'object' && !Array.isArray(nestedVerification)
      ? (nestedVerification as Record<string, unknown>).mappings
      : record.qaVerification && typeof record.qaVerification === 'object' && !Array.isArray(record.qaVerification)
        ? (record.qaVerification as Record<string, unknown>).mappings
        : undefined;
  return parseVerificationMappings(source);
}

function resolveQaAgentId(task: ZigrixTask): string | null {
  if (typeof task.qaAgentId === 'string' && task.qaAgentId.trim().length > 0) {
    return task.qaAgentId.trim();
  }
  const qaAgents = task.roleAgentMap?.qa;
  if (Array.isArray(qaAgents) && qaAgents.length > 0) {
    const agentId = String(qaAgents[0]).trim();
    if (agentId.length > 0) return agentId;
  }
  if (task.requiredAgents.length === 1) {
    const agentId = String(task.requiredAgents[0]).trim();
    if (agentId.length > 0) return agentId;
  }
  const orchestratorId = typeof task.orchestratorId === 'string' ? task.orchestratorId.trim() : '';
  const fallback = task.requiredAgents.find((agentId) => {
    const candidate = String(agentId).trim();
    return candidate.length > 0 && candidate !== orchestratorId;
  });
  return fallback ? String(fallback).trim() : null;
}

function verificationRequirements(value: unknown): { dodItems: string[]; testCases: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { dodItems: [], testCases: [] };
  const record = value as Record<string, unknown>;
  const nestedEvidence = record.evidence;
  const nestedVerification = nestedEvidence && typeof nestedEvidence === 'object' && !Array.isArray(nestedEvidence)
    ? (nestedEvidence as Record<string, unknown>).verification
    : undefined;
  const source = nestedVerification && typeof nestedVerification === 'object' && !Array.isArray(nestedVerification)
    ? nestedVerification as Record<string, unknown>
    : record.verification && typeof record.verification === 'object' && !Array.isArray(record.verification)
      ? record.verification as Record<string, unknown>
      : null;
  if (!source) return { dodItems: [], testCases: [] };
  const strings = (candidate: unknown) =>
    Array.isArray(candidate)
      ? candidate.flatMap((item) => typeof item === 'string' && item.trim() ? [item.trim()] : [])
      : [];
  return { dodItems: strings(source.dodItems), testCases: strings(source.testCases) };
}

function sameVerificationMappings(left: VerificationMapping[], right: VerificationMapping[]): boolean {
  const keys = (mappings: VerificationMapping[]) =>
    mappings.map((mapping) => `${mapping.dod}\u0000${mapping.test}`).sort();
  return JSON.stringify(keys(left)) === JSON.stringify(keys(right));
}

function verifyTask(paths: ZigrixPaths, task: ZigrixTask): Record<string, unknown> {
  const issues: string[] = [];
  const evidenceDir = path.join(paths.evidenceDir, task.taskId);
  const mergedPath = path.join(evidenceDir, '_merged.json');
  const mergedRead = readJsonRecord(mergedPath);
  const merged = mergedRead.status === 'present' ? mergedRead.value : null;
  if (mergedRead.status === 'invalid') issues.push(mergedRead.detail);
  const evidenceNames = fs.existsSync(evidenceDir)
    ? fs.readdirSync(evidenceDir).filter((name) => name.endsWith('.json') && name !== '_merged.json').sort()
    : [];
  const presentEvidenceAgents = evidenceNames.map((name) => path.basename(name, '.json'));
  const evidenceRecords: Array<{ agentId: string; value: Record<string, unknown> }> = [];
  for (const name of evidenceNames) {
    const evidencePath = path.join(evidenceDir, name);
    const evidenceRead = readJsonRecord(evidencePath);
    if (evidenceRead.status !== 'present') {
      issues.push(evidenceRead.status === 'invalid' ? evidenceRead.detail : `${evidencePath}: evidence file is missing`);
      continue;
    }
    const expectedAgentId = path.basename(name, '.json');
    const declaredAgentId = evidenceRead.value.agentId;
    if (
      Object.hasOwn(evidenceRead.value, 'agentId')
      && (typeof declaredAgentId !== 'string' || declaredAgentId !== expectedAgentId)
    ) {
      issues.push(
        `evidence identity mismatch: file '${name}' declares agentId '${
          typeof declaredAgentId === 'string' && declaredAgentId ? declaredAgentId : 'missing'
        }'`,
      );
      continue;
    }
    if (Object.hasOwn(evidenceRead.value, 'taskId') && evidenceRead.value.taskId !== task.taskId) {
      issues.push(
        `evidence identity mismatch: file '${name}' declares taskId '${String(evidenceRead.value.taskId ?? 'missing')}'`,
      );
      continue;
    }
    evidenceRecords.push({ agentId: expectedAgentId, value: evidenceRead.value });
  }
  const requiredAgents = Array.isArray(task.requiredAgents) ? task.requiredAgents.map(String).sort() : [];
  const workerAgents = Object.keys(task.workerSessions ?? {}).sort();
  const requiredRoles = Array.isArray(task.requiredRoles) ? task.requiredRoles.map(String).sort() : [];
  const roleAgentMap = task.roleAgentMap && typeof task.roleAgentMap === 'object'
    ? task.roleAgentMap as Record<string, unknown>
    : {};

  for (const agentId of requiredAgents) {
    if (!workerAgents.includes(agentId) && !presentEvidenceAgents.includes(agentId)) {
      issues.push(`required agent '${agentId}' has neither worker session nor evidence`);
    }
  }

  for (const role of requiredRoles) {
    const mappedAgents = Array.isArray(roleAgentMap[role]) ? roleAgentMap[role].map(String).filter(Boolean) : [];
    if (mappedAgents.length === 0) {
      issues.push(`required role '${role}' has no mapped agent in roleAgentMap`);
      continue;
    }
    const hasActiveArtifact = mappedAgents.some((agentId) =>
      requiredAgents.includes(agentId) || workerAgents.includes(agentId) || presentEvidenceAgents.includes(agentId));
    if (!hasActiveArtifact) {
      issues.push(`required role '${role}' has no required agent, worker session, or evidence`);
    }
  }

  const qaAgentId = resolveQaAgentId(task);
  const qaEvidenceRecords = qaAgentId === null
    ? []
    : evidenceRecords.filter((record) => record.agentId === qaAgentId);
  const qaMappings = qaEvidenceRecords.flatMap((record) => legacyVerificationMappings(record.value));
  const qaRequirements = qaEvidenceRecords.map((record) => verificationRequirements(record.value));
  const requiredDodItems = [...new Set(qaRequirements.flatMap((requirement) => requirement.dodItems))];
  const requiredTestCases = [...new Set(qaRequirements.flatMap((requirement) => requirement.testCases))];
  const missingDodItems = requiredDodItems.filter(
    (dod) => !qaMappings.some((mapping) => mapping.dod === dod),
  );
  const missingTestCases = requiredTestCases.filter(
    (test) => !qaMappings.some((mapping) => mapping.test === test),
  );
  const reporting = ['DONE_PENDING_REPORT', 'REPORTED'].includes(task.status);

  if (merged) {
    const mergedPresent = sortedStrings(merged.presentAgents);
    const mergedMissing = sortedStrings(merged.missingAgents);
    const computedMissing = requiredAgents.filter((agentId) => !presentEvidenceAgents.includes(agentId)).sort();
    if (!sameStringArray(mergedPresent, presentEvidenceAgents)) {
      issues.push('merged presentAgents does not match evidence files');
    }
    if (!sameStringArray(mergedMissing, computedMissing)) {
      issues.push('merged missingAgents does not match requiredAgents/evidence files');
    }

    if (reporting && merged.complete !== true) {
      issues.push(`task is ${task.status} but merged evidence is incomplete`);
    }

    const actualQaPresent = qaEvidenceRecords.length > 0;
    if (Object.hasOwn(merged, 'qaAgentId') && merged.qaAgentId !== qaAgentId) {
      issues.push('merged qaAgentId does not match the task QA assignment');
    }
    if (Object.hasOwn(merged, 'qaPresent') && merged.qaPresent !== actualQaPresent) {
      issues.push('merged qaPresent does not match QA evidence files');
    }
    const mergedQaVerification = merged.qaVerification
      && typeof merged.qaVerification === 'object'
      && !Array.isArray(merged.qaVerification)
      ? merged.qaVerification as Record<string, unknown>
      : null;
    if (mergedQaVerification && !Array.isArray(mergedQaVerification.mappings)) {
      issues.push('merged QA verification mappings are malformed');
    } else if (
      mergedQaVerification
      && !sameVerificationMappings(parseVerificationMappings(mergedQaVerification.mappings), qaMappings)
    ) {
      issues.push('merged QA verification mappings do not match QA evidence files');
    }

    if (reporting && actualQaPresent && qaMappings.length === 0) {
      issues.push('task reached reporting state without DoD↔test verification mapping for QA evidence');
    }
    if (reporting && actualQaPresent && (missingDodItems.length > 0 || missingTestCases.length > 0)) {
      const uncovered = [
        missingDodItems.length > 0 ? `DoD items: ${missingDodItems.join(', ')}` : null,
        missingTestCases.length > 0 ? `test cases: ${missingTestCases.join(', ')}` : null,
      ].filter((detail): detail is string => detail !== null);
      issues.push(`QA verification mapping coverage is incomplete for ${uncovered.join('; ')}`);
    }
  } else if (['DONE_PENDING_REPORT', 'REPORTED'].includes(task.status)) {
    issues.push(`task is ${task.status} but merged evidence is missing`);
  }

  return {
    taskId: task.taskId,
    status: task.status,
    requiredAgents,
    requiredRoles,
    workerAgents,
    presentEvidenceAgents,
    mergedExists: Boolean(merged),
    ok: issues.length === 0,
    issues,
  };
}

function verifyIndex(paths: ZigrixPaths, tasks: ZigrixTask[]): Record<string, unknown> {
  const issues: string[] = [];
  const indexRead = readJsonRecord(paths.indexFile);
  if (indexRead.status !== 'present') {
    issues.push(indexRead.status === 'invalid' ? indexRead.detail : 'index.json is missing');
    return { ok: false, issues };
  }
  const index = indexRead.value;

  const counts = index.counts && typeof index.counts === 'object' ? index.counts as Record<string, unknown> : {};
  const statusBuckets = index.statusBuckets && typeof index.statusBuckets === 'object'
    ? index.statusBuckets as Record<string, unknown>
    : {};
  const taskSummaries = index.taskSummaries && typeof index.taskSummaries === 'object'
    ? index.taskSummaries as Record<string, unknown>
    : {};
  const activeTasks = index.activeTasks && typeof index.activeTasks === 'object'
    ? index.activeTasks as Record<string, unknown>
    : {};

  if (Number(counts.tasks ?? -1) !== tasks.length) {
    issues.push(`index counts.tasks mismatch: expected ${tasks.length}, got ${String(counts.tasks ?? 'missing')}`);
  }

  const expectedBuckets = new Map<string, string[]>();
  for (const task of tasks) {
    expectedBuckets.set(task.status, [...(expectedBuckets.get(task.status) ?? []), task.taskId]);

    const summary = taskSummaries[task.taskId];
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
      issues.push(`taskSummaries missing entry for ${task.taskId}`);
      continue;
    }
    if ((summary as Record<string, unknown>).status !== task.status) {
      issues.push(`taskSummaries status mismatch for ${task.taskId}`);
    }
  }

  for (const [status, taskIds] of expectedBuckets.entries()) {
    const indexed = sortedStrings(statusBuckets[status]);
    if (!sameStringArray(indexed, taskIds)) {
      issues.push(`statusBuckets mismatch for ${status}`);
    }
  }

  const expectedActiveStatuses = new Set(['OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE_PENDING_REPORT']);
  const expectedActiveTaskIds = tasks.filter((task) => expectedActiveStatuses.has(task.status)).map((task) => task.taskId).sort();
  const indexedActiveTaskIds = Object.keys(activeTasks).sort();
  if (!sameStringArray(indexedActiveTaskIds, expectedActiveTaskIds)) {
    issues.push('activeTasks mismatch with task statuses');
  }

  return { ok: issues.length === 0, issues };
}

export function verifyState(paths: ZigrixPaths): Record<string, unknown> {
  const tasks = listTasks(paths);
  const checks = tasks.map((task) => verifyTask(paths, task));
  const failures = checks.filter((item) => item.ok === false);
  const indexCheck = verifyIndex(paths, tasks);
  return {
    ok: failures.length === 0 && indexCheck.ok === true,
    taskCount: tasks.length,
    failedCount: failures.length + (indexCheck.ok === true ? 0 : 1),
    checks,
    index: indexCheck,
  };
}

export type RequiredDispatchGeneration = {
  dispatchId: string;
  dispatchGeneration: number;
  executionPlanHash?: string;
  executionPlanVersion?: number;
};
export type PlanBoundRequiredDispatchGeneration = RequiredDispatchGeneration & {
  executionPlanHash: string;
  executionPlanVersion: number;
};

export function bindRequiredDispatchGeneration(
  identity: Pick<RequiredDispatchGeneration, 'dispatchId' | 'dispatchGeneration'>,
  executionPlan: Pick<ExecutionPlanBinding, 'executionPlanHash' | 'executionPlanVersion'>,
): PlanBoundRequiredDispatchGeneration {
  return {
    ...identity,
    executionPlanHash: executionPlan.executionPlanHash,
    executionPlanVersion: executionPlan.executionPlanVersion,
  };
}

export type PlanBoundDispatchFence = DispatchAttemptRecord['fence'] & {
  executionPlanHash: string;
  executionPlanVersion: number;
};

export function isPlanBoundDispatchFence(
  fence: DispatchAttemptRecord['fence'],
): fence is PlanBoundDispatchFence {
  const candidate = fence as DispatchAttemptRecord['fence'] & Partial<ExecutionPlanBinding>;
  return typeof candidate.executionPlanHash === 'string'
    && /^[0-9a-f]{64}$/.test(candidate.executionPlanHash)
    && Number.isSafeInteger(candidate.executionPlanVersion)
    && Number(candidate.executionPlanVersion) >= 1;
}


export type CompletionEligibilityFailureCode =
  | 'goal_unavailable'
  | 'goal_revision_mismatch'
  | 'task_not_member'
  | 'required_unit_set_mismatch'
  | 'execution_plan_mismatch'
  | 'dispatch_unavailable'
  | 'dispatch_generation_stale'
  | 'dispatch_not_successful'
  | 'evidence_missing'
  | 'evidence_parse_failed'
  | 'evidence_schema_invalid'
  | 'evidence_hash_mismatch'
  | 'evidence_merge_incomplete'
  | 'qa_verification_failed'
  | 'dod_coverage_incomplete'
  | 'verification_state_changed';

export type CompletionEligibilityFailure = {
  code: CompletionEligibilityFailureCode;
  detail: string;
  unitId?: string;
  evidenceId?: string;
};

export type CompletionEligibilityUnitResult = {
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  result: DispatchResult;
};

export type CompletionEligibilityResult =
  | {
    eligible: true;
    verificationHash: string;
    goalRevision: number;
    executionPlanHash: string;
    executionPlanVersion: number;
    unitResults: CompletionEligibilityUnitResult[];
    evidenceRefs: EvidenceReference[];
  }
  | {
    eligible: false;
    code: CompletionEligibilityFailureCode;
    failures: CompletionEligibilityFailure[];
    observedGoalRevision: number | null;
  };

export type CompletionEvidence = {
  schemaVersion: 1;
  kind: 'completion_evidence';
  evidenceId: string;
  goalId: string;
  taskId: string;
  unitId: string;
  dispatchId: string;
  dispatchGeneration: number;
  agentId: string;
  role: 'worker' | 'qa';
  outcome: 'passed' | 'failed';
  dodItems: string[];
  requiredTests: string[];
  testResults: Array<{ test: string; status: 'passed' | 'failed' }>;
  mappings: VerificationMapping[];
};

const COMPLETION_EVIDENCE_KEYS = [
  'schemaVersion',
  'kind',
  'evidenceId',
  'goalId',
  'taskId',
  'unitId',
  'dispatchId',
  'dispatchGeneration',
  'agentId',
  'role',
  'outcome',
  'dodItems',
  'requiredTests',
  'testResults',
  'mappings',
] as const;

function failure(
  code: CompletionEligibilityFailureCode,
  detail: string,
  observedGoalRevision: number | null,
  context: Pick<CompletionEligibilityFailure, 'unitId' | 'evidenceId'> = {},
): CompletionEligibilityResult {
  return { eligible: false, code, failures: [{ code, detail, ...context }], observedGoalRevision };
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record).sort();
  return sameStringArray(actual, [...keys]);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function uniqueNonEmptyStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmptyString) && new Set(value).size === value.length;
}

type PlannedCompletionRequirements = {
  dodItems: string[];
  requiredTests: string[];
};

function plannedCompletionRequirements(unit: unknown): PlannedCompletionRequirements | null {
  if (!unit || typeof unit !== 'object' || Array.isArray(unit)) return null;
  const record = unit as Record<string, unknown>;
  const dod = typeof record.dod === 'string' ? record.dod.trim() : '';
  if (!dod || !uniqueNonEmptyStrings(record.requiredTests) || record.requiredTests.length === 0) return null;
  return { dodItems: [dod], requiredTests: record.requiredTests };
}

function exactlyMatchesRequirements(
  evidence: CompletionEvidence[],
  requirements: PlannedCompletionRequirements,
): boolean {
  const plannedDod = new Set(requirements.dodItems);
  const plannedTests = new Set(requirements.requiredTests);
  const declaredDod = new Set(evidence.flatMap((item) => item.dodItems));
  const declaredTests = new Set(evidence.flatMap((item) => item.requiredTests));
  const reportedTests = new Set(evidence.flatMap((item) => item.testResults.map((result) => result.test)));
  const passedTests = new Set(evidence.flatMap((item) =>
    item.testResults.filter((result) => result.status === 'passed').map((result) => result.test)));
  const mappings = evidence.flatMap((item) => item.mappings);

  return sameStringArray([...declaredDod], [...plannedDod])
    && sameStringArray([...declaredTests], [...plannedTests])
    && sameStringArray([...reportedTests], [...plannedTests])
    && mappings.every((mapping) => plannedDod.has(mapping.dod) && plannedTests.has(mapping.test))
    && [...plannedDod].every((dod) =>
      mappings.some((mapping) => mapping.dod === dod && passedTests.has(mapping.test)))
    && [...plannedTests].every((test) => passedTests.has(test));
}

function parseCompletionEvidence(value: unknown): CompletionEvidence | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!exactKeys(record, COMPLETION_EVIDENCE_KEYS)) return null;
  if (record.schemaVersion !== 1 || record.kind !== 'completion_evidence') return null;
  if (![record.evidenceId, record.goalId, record.taskId, record.unitId, record.dispatchId, record.agentId].every(nonEmptyString)) {
    return null;
  }
  if (!Number.isSafeInteger(record.dispatchGeneration) || Number(record.dispatchGeneration) < 1) return null;
  if (record.role !== 'worker' && record.role !== 'qa') return null;
  if (record.outcome !== 'passed' && record.outcome !== 'failed') return null;
  if (!uniqueNonEmptyStrings(record.dodItems) || !uniqueNonEmptyStrings(record.requiredTests)) return null;
  if (!Array.isArray(record.testResults) || !Array.isArray(record.mappings)) return null;
  const testResults: CompletionEvidence['testResults'] = record.testResults.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const result = item as Record<string, unknown>;
    return exactKeys(result, ['test', 'status']) && nonEmptyString(result.test) && (result.status === 'passed' || result.status === 'failed')
      ? [{ test: result.test, status: result.status as 'passed' | 'failed' }]
      : [];
  });
  if (testResults.length !== record.testResults.length || new Set(testResults.map((item) => item.test)).size !== testResults.length) {
    return null;
  }
  const mappings = parseVerificationMappings(record.mappings);
  if (mappings.length !== record.mappings.length) return null;
  return {
    schemaVersion: 1,
    kind: 'completion_evidence',
    evidenceId: record.evidenceId as string,
    goalId: record.goalId as string,
    taskId: record.taskId as string,
    unitId: record.unitId as string,
    dispatchId: record.dispatchId as string,
    dispatchGeneration: record.dispatchGeneration as number,
    agentId: record.agentId as string,
    role: record.role,
    outcome: record.outcome,
    dodItems: record.dodItems,
    requiredTests: record.requiredTests,
    testResults,
    mappings,
  };
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
export function canonicalExecutionPlanHash(
  task: TaskExecutionPlan,
  requiredUnitIds: readonly string[],
): string | null {
  if (requiredUnitIds.length === 0 || new Set(requiredUnitIds).size !== requiredUnitIds.length) return null;
  const allUnits = task.executionUnits ?? [];
  if (new Set(allUnits.map((unit) => unit.id)).size !== allUnits.length) return null;
  const unitsById = new Map(allUnits.map((unit) => [unit.id, unit]));
  if (requiredUnitIds.some((unitId) => !unitsById.has(unitId))) return null;
  const units: Array<ExecutionUnit & { readonly requiredTests: readonly [string, ...string[]] }> = [];
  for (const unit of allUnits) {
    const requiredTests = unit.requiredTests;
    if (
      !Array.isArray(requiredTests)
      || requiredTests.length === 0
      || requiredTests.some((test) => typeof test !== 'string' || test.trim().length === 0)
    ) return null;
    units.push(unit as ExecutionUnit & { readonly requiredTests: readonly [string, ...string[]] });
  }
  units.sort((left, right) => left.id.localeCompare(right.id));
  const manifest = {
    taskId: task.taskId,
    ...(task.executionPolicy === undefined ? {} : { executionPolicy: task.executionPolicy }),
    requiredUnitIds: [...requiredUnitIds].sort(),
    units: units.map((unit) => ({
      id: unit.id,
      title: unit.title,
      kind: unit.kind,
      owner: unit.owner,
      workPackage: unit.workPackage,
      dependsOn: [...unit.dependsOn].sort(),
      parallel: unit.parallel,
      dod: unit.dod,
      requiredTests: [...unit.requiredTests],
    })),
  };
  return sha256(`zigrix:canonical-execution-plan:v1\0${stableStringify(manifest)}`);
}
function isContainedPath(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function attemptIdentity(attempts: DispatchAttemptRecord[], goalId: string, taskId: string): string {
  return stableStringify(attempts
    .filter((attempt) => attempt.goalId === goalId && attempt.taskId === taskId)
    .sort((left, right) => `${left.unitId}\0${left.dispatchGeneration}\0${left.dispatchId}`.localeCompare(`${right.unitId}\0${right.dispatchGeneration}\0${right.dispatchId}`)));
}

export type CompletionVerificationPurpose = 'completion' | 'legacy_adoption';

export function verifyCompletionEligibility(params: {
  paths: ZigrixPaths;
  goalId: string;
  taskId: string;
  expectedGoalRevision: number;
  requiredDispatchGenerations: Record<string, RequiredDispatchGeneration>;
  purpose?: CompletionVerificationPurpose;
}): CompletionEligibilityResult {
  let initialGoal;
  try {
    initialGoal = readGoalRecord(params.paths, params.goalId);
  } catch (error) {
    return failure('goal_unavailable', error instanceof Error ? error.message : String(error), null);
  }
  if (initialGoal === null) return failure('goal_unavailable', 'Goal is missing', null);
  const observedRevision = initialGoal.revision;
  if (observedRevision !== params.expectedGoalRevision) {
    return failure('goal_revision_mismatch', `Expected Goal revision ${params.expectedGoalRevision}, observed ${observedRevision}`, observedRevision);
  }
  const purpose = params.purpose ?? 'completion';
  const legacyAdoption = purpose === 'legacy_adoption';
  if (initialGoal.status !== 'open') {
    return failure('task_not_member', `Goal status ${initialGoal.status} is not active`, observedRevision);
  }
  const membership = initialGoal.taskMemberships.find((candidate) => candidate.taskId === params.taskId);
  const hasLegacyProvenance = initialGoal.legacyProvenance.some(
    (provenance) => provenance.taskId === params.taskId,
  );
  if (
    !membership
    || (legacyAdoption
      ? !hasLegacyProvenance
        || (membership.lifecycle !== 'terminal_pending_report' && membership.lifecycle !== 'terminal_reported')
      : membership.lifecycle !== 'terminal_pending_report' && membership.lifecycle !== 'terminal_reported')
  ) {
    return failure(
      'task_not_member',
      legacyAdoption
        ? 'Task is not a legacy Goal member eligible for explicit adoption'
        : 'Task is not a terminal member eligible for proposal or approval',
      observedRevision,
    );
  }

  const requiredUnits = [...membership.requiredUnitIds].sort();
  const suppliedUnits = Object.keys(params.requiredDispatchGenerations).sort();
  if (requiredUnits.length === 0 || !sameStringArray(requiredUnits, suppliedUnits)) {
    return failure(
      'required_unit_set_mismatch',
      `Required units ${JSON.stringify(requiredUnits)} do not exactly match supplied units ${JSON.stringify(suppliedUnits)}`,
      observedRevision,
    );
  }
  let task: TaskExecutionPlan | null;
  try {
    task = readTaskExecutionPlan(params.paths, params.goalId, params.taskId);
  } catch (error) {
    return failure('dispatch_unavailable', error instanceof Error ? error.message : String(error), observedRevision);
  }
  const executionPlan = membership.executionPlan;
  const observedExecutionPlanHash = task === null
    ? null
    : canonicalExecutionPlanHash(task, requiredUnits);
  if (
    task === null
    || executionPlan === undefined
    || observedExecutionPlanHash === null
    || observedExecutionPlanHash !== executionPlan.executionPlanHash
  ) {
    return failure(
      'execution_plan_mismatch',
      'The current task execution plan is not bound to this Goal membership revision',
      observedRevision,
    );
  }
  const executionUnits = new Map((task.executionUnits ?? []).map((unit) => [unit.id, unit]));
  const plannedRequirements = new Map<string, PlannedCompletionRequirements>();
  for (const unitId of requiredUnits) {
    const requirements = plannedCompletionRequirements(executionUnits.get(unitId));
    if (!requirements) {
      return failure(
        'dod_coverage_incomplete',
        'Every required execution unit must declare a non-empty DoD and required test plan',
        observedRevision,
        { unitId },
      );
    }
    plannedRequirements.set(unitId, requirements);
  }
  const qaUnitIds = new Set(requiredUnits.filter((unitId) => executionUnits.get(unitId)?.kind === 'verification'));
  if (qaUnitIds.size === 0) {
    return failure('qa_verification_failed', 'An authoritative verification execution unit is required', observedRevision);
  }

  let managedEvidenceDir: string;
  try {
    managedEvidenceDir = fs.realpathSync(params.paths.evidenceDir);
  } catch (error) {
    return failure('evidence_missing', error instanceof Error ? error.message : String(error), observedRevision);
  }

  const initialTaskIdentity = stableStringify(task);
  let initialAttempts: DispatchAttemptRecord[];
  try {
    initialAttempts = listDispatchAttemptRecords(params.paths);
  } catch (error) {
    return failure('dispatch_unavailable', error instanceof Error ? error.message : String(error), observedRevision);
  }
  const initialAttemptIdentity = attemptIdentity(initialAttempts, params.goalId, params.taskId);
  const unitResults: CompletionEligibilityUnitResult[] = [];
  const evidenceInputs: Array<{ reference: EvidenceReference; evidence: CompletionEvidence; rawHash: string; filePath: string }> = [];
  const seenEvidenceIds = new Set<string>();
  const seenEvidenceFiles = new Set<string>();

  for (const unitId of requiredUnits) {
    const required = params.requiredDispatchGenerations[unitId];
    if (!required || !nonEmptyString(required.dispatchId) || !Number.isSafeInteger(required.dispatchGeneration) || required.dispatchGeneration < 1) {
      return failure('dispatch_unavailable', 'Required dispatch identity is invalid', observedRevision, { unitId });
    }
    if (
      required.executionPlanHash !== executionPlan.executionPlanHash
      || required.executionPlanVersion !== executionPlan.executionPlanVersion
    ) {
      return failure(
        'execution_plan_mismatch',
        'Required dispatch identity is not bound to the Goal membership execution plan',
        observedRevision,
        { unitId },
      );
    }
    const unitAttempts = initialAttempts.filter(
      (attempt) => attempt.goalId === params.goalId && attempt.taskId === params.taskId && attempt.unitId === unitId,
    );
    const attempt = unitAttempts.find(
      (candidate) => candidate.dispatchId === required.dispatchId && candidate.dispatchGeneration === required.dispatchGeneration,
    );
    if (!attempt) return failure('dispatch_unavailable', 'Required dispatch attempt is missing', observedRevision, { unitId });
    const latestGeneration = Math.max(...unitAttempts.map((candidate) => candidate.dispatchGeneration));
    const latest = unitAttempts.filter((candidate) => candidate.dispatchGeneration === latestGeneration);
    if (required.dispatchGeneration !== latestGeneration || latest.length !== 1 || latest[0]?.dispatchId !== required.dispatchId) {
      return failure('dispatch_generation_stale', 'Required dispatch is not the unique active generation', observedRevision, { unitId });
    }
    if (
      attempt.status !== 'success'
      || attempt.result?.status !== 'success'
      || attempt.fence.goalRevision > observedRevision
      || attempt.fence.goalRevision < executionPlan.changedBy.expectedGoalRevision
        + (executionPlan.changedBy.allowedOperation === 'create_goal' ? 0 : 1)
      || attempt.fence.dispatchId !== attempt.dispatchId
      || attempt.fence.dispatchGeneration !== attempt.dispatchGeneration
      || attempt.fence.issuedBy.allowedOperation !== 'create_dispatch'
      || attempt.fence.issuedBy.expectedGoalRevision !== attempt.fence.goalRevision
      || attempt.fence.invalidatedByOperationId !== null
      || attempt.fence.invalidatedAt !== null
      || !isPlanBoundDispatchFence(attempt.fence)
      || attempt.fence.executionPlanHash !== executionPlan.executionPlanHash
      || attempt.fence.executionPlanVersion !== executionPlan.executionPlanVersion
    ) {
      return failure('dispatch_not_successful', 'Active dispatch does not have a valid, noninvalidated Goal-revision fence and successful result', observedRevision, { unitId });
    }
    const plannedUnit = executionUnits.get(unitId);
    if (plannedUnit === undefined || attempt.ownerAgentId !== plannedUnit.owner) {
      return failure(
        'dispatch_not_successful',
        'Active dispatch owner must match the planned execution-unit owner',
        observedRevision,
        { unitId },
      );
    }
    if (attempt.result.evidenceRefs.length === 0) {
      return failure('evidence_missing', 'Successful dispatch has no evidence references', observedRevision, { unitId });
    }
    unitResults.push({ unitId, dispatchId: attempt.dispatchId, dispatchGeneration: attempt.dispatchGeneration, result: attempt.result });

    for (const reference of [...attempt.result.evidenceRefs].sort((left, right) => left.evidenceId.localeCompare(right.evidenceId))) {
      if (seenEvidenceIds.has(reference.evidenceId)) {
        return failure('evidence_merge_incomplete', 'Evidence references must be unique across required units', observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      seenEvidenceIds.add(reference.evidenceId);
      let filePath = path.isAbsolute(reference.filePath)
        ? path.normalize(reference.filePath)
        : path.resolve(params.paths.baseDir, reference.filePath);
      let raw: Buffer;
      try {
        filePath = fs.realpathSync(filePath);
        if (!isContainedPath(managedEvidenceDir, filePath)) {
          return failure('evidence_missing', 'Evidence file is outside managed evidence storage', observedRevision, { unitId, evidenceId: reference.evidenceId });
        }
        if (seenEvidenceFiles.has(filePath)) {
          return failure('evidence_merge_incomplete', 'Evidence references must be unique across required units', observedRevision, { unitId, evidenceId: reference.evidenceId });
        }
        seenEvidenceFiles.add(filePath);
        raw = fs.readFileSync(filePath);
      } catch (error) {
        return failure('evidence_missing', error instanceof Error ? error.message : String(error), observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      const rawHash = sha256(raw);
      if (rawHash !== reference.sha256) {
        return failure('evidence_hash_mismatch', 'Evidence content hash does not match its reference', observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString('utf8')) as unknown;
      } catch {
        return failure('evidence_parse_failed', 'Evidence is not valid JSON', observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      const evidence = parseCompletionEvidence(parsed);
      if (!evidence) {
        return failure('evidence_schema_invalid', 'Evidence does not match completion_evidence schema version 1', observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      if (
        evidence.evidenceId !== reference.evidenceId ||
        evidence.goalId !== params.goalId ||
        evidence.taskId !== params.taskId ||
        evidence.unitId !== unitId ||
        evidence.dispatchId !== attempt.dispatchId ||
        evidence.dispatchGeneration !== attempt.dispatchGeneration ||
        evidence.agentId !== attempt.ownerAgentId
      ) {
        return failure('evidence_schema_invalid', 'Evidence identity or actor is not bound to the active dispatch', observedRevision, { unitId, evidenceId: reference.evidenceId });
      }
      const expectedEvidenceRole = qaUnitIds.has(unitId) ? 'qa' : 'worker';
      if (evidence.role !== expectedEvidenceRole) {
        return failure(
          'evidence_schema_invalid',
          `Evidence role must be ${expectedEvidenceRole} for this execution unit`,
          observedRevision,
          { unitId, evidenceId: reference.evidenceId },
        );
      }
      evidenceInputs.push({ reference, evidence, rawHash, filePath });
    }
  }

  for (const unitId of requiredUnits) {
    const unitEvidence = evidenceInputs.filter((item) => item.evidence.unitId === unitId);
    if (unitEvidence.length === 0) {
      return failure('evidence_merge_incomplete', 'Every required unit must contribute evidence', observedRevision, { unitId });
    }
    if (unitEvidence.some((item) => item.evidence.testResults.some((result) => result.status !== 'passed'))) {
      return failure('dod_coverage_incomplete', 'Every reported test must pass', observedRevision, { unitId });
    }
    if (!qaUnitIds.has(unitId) && unitEvidence.some((item) => item.evidence.outcome !== 'passed')) {
      return failure('dod_coverage_incomplete', 'Every non-QA evidence outcome must pass', observedRevision, { unitId });
    }
    const declaredDod = new Set(unitEvidence.flatMap((item) => item.evidence.dodItems));
    const declaredTests = new Set(unitEvidence.flatMap((item) => item.evidence.requiredTests));
    const passedTests = new Set(unitEvidence.flatMap((item) =>
      item.evidence.testResults.filter((result) => result.status === 'passed').map((result) => result.test)));
    const mappings = unitEvidence.flatMap((item) => item.evidence.mappings);
    if (
      declaredDod.size === 0
      || [...declaredDod].some((dod) =>
        !mappings.some((mapping) => mapping.dod === dod && passedTests.has(mapping.test)))
      || [...declaredTests].some((test) => !passedTests.has(test))
    ) {
      return failure('dod_coverage_incomplete', 'Evidence declarations must be completely covered by successful tests', observedRevision, { unitId });
    }
    if (!qaUnitIds.has(unitId)) {
      const requirements = plannedRequirements.get(unitId);
      if (!requirements || !exactlyMatchesRequirements(
        unitEvidence.map((item) => item.evidence),
        requirements,
      )) {
        return failure(
          'dod_coverage_incomplete',
          'Worker evidence must exactly cover the execution unit planned DoD and required tests',
          observedRevision,
          { unitId },
        );
      }
    }
  }

  const allPlannedRequirements = {
    dodItems: [...new Set(requiredUnits.flatMap((unitId) => plannedRequirements.get(unitId)?.dodItems ?? []))],
    requiredTests: [...new Set(requiredUnits.flatMap((unitId) => plannedRequirements.get(unitId)?.requiredTests ?? []))],
  };
  const qaEvidence = evidenceInputs.filter((item) => {
    if (!qaUnitIds.has(item.evidence.unitId)) return false;
    const attempt = initialAttempts.find((candidate) =>
      candidate.goalId === params.goalId
      && candidate.taskId === params.taskId
      && candidate.unitId === item.evidence.unitId
      && candidate.dispatchId === item.evidence.dispatchId
      && candidate.dispatchGeneration === item.evidence.dispatchGeneration);
    const unit = executionUnits.get(item.evidence.unitId);
    return attempt !== undefined && unit?.owner === attempt.ownerAgentId;
  });
  if (
    qaEvidence.length === 0
    || qaEvidence.some((item) => item.evidence.outcome !== 'passed')
    || !exactlyMatchesRequirements(
      qaEvidence.map((item) => item.evidence),
      allPlannedRequirements,
    )
  ) {
    return failure('qa_verification_failed', 'Authoritative verification-unit evidence must exactly cover the planned DoD and required tests', observedRevision);
  }

  let finalGoal;
  let finalAttempts: DispatchAttemptRecord[];
  let finalTask: TaskExecutionPlan | null;
  try {
    finalGoal = readGoalRecord(params.paths, params.goalId);
    finalAttempts = listDispatchAttemptRecords(params.paths);
    finalTask = readTaskExecutionPlan(params.paths, params.goalId, params.taskId);
  } catch (error) {
    return failure('verification_state_changed', error instanceof Error ? error.message : String(error), observedRevision);
  }
  if (
    finalGoal === null ||
    stableStringify(finalGoal) !== stableStringify(initialGoal) ||
    stableStringify(finalTask) !== initialTaskIdentity ||
    attemptIdentity(finalAttempts, params.goalId, params.taskId) !== initialAttemptIdentity
  ) {
    return failure('verification_state_changed', 'Goal revision or active dispatch generations changed during verification', finalGoal?.revision ?? null);
  }
  for (const input of evidenceInputs) {
    try {
      if (sha256(fs.readFileSync(input.filePath)) !== input.rawHash) {
        return failure('verification_state_changed', 'Evidence changed during verification', observedRevision, { evidenceId: input.reference.evidenceId });
      }
    } catch {
      return failure('verification_state_changed', 'Evidence became unavailable during verification', observedRevision, { evidenceId: input.reference.evidenceId });
    }
  }

  const hashManifest = {
    goalId: params.goalId,
    taskId: params.taskId,
    executionPlanHash: executionPlan.executionPlanHash,
    executionPlanVersion: executionPlan.executionPlanVersion,
    units: unitResults.map((unit) => ({
      unitId: unit.unitId,
      dispatchId: unit.dispatchId,
      dispatchGeneration: unit.dispatchGeneration,
      resultHash: unit.result.resultHash,
      evidence: evidenceInputs
        .filter((item) => item.evidence.unitId === unit.unitId)
        .map((item) => ({ evidenceId: item.reference.evidenceId, sha256: item.rawHash }))
        .sort((left, right) => left.evidenceId.localeCompare(right.evidenceId)),
    })),
  };
  const verificationHash = sha256(`zigrix:completion-eligibility:v2\0${stableStringify(hashManifest)}`);
  return {
    eligible: true,
    verificationHash,
    goalRevision: observedRevision,
    executionPlanHash: executionPlan.executionPlanHash,
    executionPlanVersion: executionPlan.executionPlanVersion,
    unitResults,
    evidenceRefs: evidenceInputs.map((item) => item.reference),
  };
}
