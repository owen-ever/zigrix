import fs from 'node:fs';
import path from 'node:path';

import { executeTaskCommand, resolveOrchestratorPrincipal } from '../state/task-commands.js';
import type { CommandReceipt, CommitFailure, TaskMetadataV2 } from '../state/task-model.js';
import { type ZigrixPaths } from '../state/paths.js';
import { digestValue, readTaskMetadata } from '../state/task-store.js';
import { mergeEvidence } from './evidence.js';
import { renderReport } from './report.js';

function deterministicCommandId(
  operation: string,
  taskId: string,
  expectedRevision: number,
  payload: unknown,
): string {
  return digestValue({
    schemaVersion: 1,
    scope: 'zigrix-orchestration',
    operation,
    taskId,
    expectedRevision,
    payload,
  });
}

function failedCommand(
  taskId: string,
  operation: string,
  result: CommitFailure,
  params: {
    partialCommit: boolean;
    steps: Array<Record<string, unknown>>;
  },
): Record<string, unknown> {
  return {
    ok: false,
    taskId,
    operation,
    outcome: result.outcome,
    error: result.error,
    snapshotUnchanged: !params.partialCommit && result.snapshotUnchanged,
    failedStepSnapshotUnchanged: result.snapshotUnchanged,
    partialCommit: params.partialCommit,
    steps: params.steps,
    ...(result.receipt ? { receipt: result.receipt } : {}),
    ...(result.pending ? { pending: result.pending } : {}),
  };
}

function readMergedEvidence(paths: ZigrixPaths, taskId: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(paths.evidenceDir, taskId, '_merged.json'), 'utf8'),
    ) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function securityDispositionFromEvidence(evidence: Record<string, unknown>): string | null {
  const security = evidence.security;
  const nested = security && typeof security === 'object' && !Array.isArray(security)
    ? security as Record<string, unknown>
    : {};
  const review = evidence.securityReview;
  const nestedReview = review && typeof review === 'object' && !Array.isArray(review)
    ? review as Record<string, unknown>
    : {};
  const raw =
    evidence.securityDisposition ??
    nested.disposition ??
    nestedReview.disposition ??
    evidence.disposition;
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toUpperCase();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const status = record.status ?? record.disposition;
    if (typeof status === 'string' && status.trim()) return status.trim().toUpperCase();
    if (record.accepted === true) return 'ACCEPTED';
  }
  return null;
}

function resolveSecurityReadiness(
  merged: Record<string, unknown>,
  required: boolean,
  securityAgentIds: string[],
): {
  required: boolean;
  complete: boolean;
  acceptedAgentIds: string[];
  dispositions: Array<{ agentId: string; disposition: string }>;
} {
  const requiredIds = new Set(securityAgentIds);
  const acceptedDispositions = new Set([
    'ACCEPTED',
    'APPROVED',
    'PASS',
    'PASSED',
    'NO_ISSUES',
    'NO-ISSUES',
    'NO_FINDINGS',
    'NO-FINDINGS',
    'CLEAR',
    'CLEAN',
  ]);
  const items = Array.isArray(merged.items) ? merged.items : [];
  const dispositions = items.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    const agentId = typeof row.agentId === 'string' ? row.agentId : '';
    if (!requiredIds.has(agentId)) return [];
    const evidence = row.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence)
      ? row.evidence as Record<string, unknown>
      : {};
    const disposition = securityDispositionFromEvidence(evidence);
    return disposition ? [{ agentId, disposition }] : [];
  });
  const acceptedAgentIds = [...new Set(
    dispositions
      .filter((item) => acceptedDispositions.has(item.disposition))
      .map((item) => item.agentId),
  )].sort();
  return {
    required,
    complete: !required ||
      securityAgentIds.every((agentId) => acceptedAgentIds.includes(agentId)),
    acceptedAgentIds,
    dispositions,
  };
}

function exactPrincipal(snapshot: TaskMetadataV2, params: {
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  bindingEpoch?: number;
}) {
  if (!params.agentId || !params.sessionKey || !params.sessionId ||
      !Number.isSafeInteger(params.bindingEpoch) || (params.bindingEpoch ?? 0) < 1) {
    throw new Error('exact orchestrator agentId/sessionKey/sessionId/bindingEpoch are required');
  }
  return resolveOrchestratorPrincipal(snapshot, {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    bindingEpoch: params.bindingEpoch as number,
  });
}

export function finalizeTask(paths: ZigrixPaths, params: {
  taskId: string;
  autoReport?: boolean;
  secIssues?: boolean;
  qaIssues?: boolean;
  qaAccepted?: boolean;
  securityAccepted?: boolean;
  qaAgentId?: string;
  securityAgentIds?: string[];
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  bindingEpoch?: number;
  expectedRevision?: number;
  commandId?: string;
  reportCommandId?: string;
}): Record<string, unknown> | null {
  const snapshot = readTaskMetadata(paths, params.taskId);
  if (!snapshot) return null;

  const reviewPolicy = snapshot.reviewPolicy;
  const qaAgentId = reviewPolicy.qa.agentId ?? undefined;
  const requiredSecurityAgentIds = [...reviewPolicy.security.agentIds];

  const callerQaAgentId = params.qaAgentId === undefined ? undefined : params.qaAgentId.trim();
  const callerSecurityAgentIds = params.securityAgentIds === undefined
    ? undefined
    : [...new Set(params.securityAgentIds.map((agentId) => agentId.trim()))].sort();
  const qaBindingMismatch = callerQaAgentId !== undefined &&
    callerQaAgentId !== reviewPolicy.qa.agentId;
  const securityBindingMismatch = callerSecurityAgentIds !== undefined &&
    (callerSecurityAgentIds.length !== requiredSecurityAgentIds.length ||
      callerSecurityAgentIds.some((agentId, index) => agentId !== requiredSecurityAgentIds[index]));
  if (qaBindingMismatch || securityBindingMismatch) {
    return {
      ok: false,
      taskId: params.taskId,
      complete: false,
      error: {
        code: 'review_policy_mismatch',
        message: 'Caller review identities must exactly match the immutable stored review policy',
      },
      reviewPolicy,
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: false,
    };
  }

  const missingUnits = snapshot.units
    .filter((unit) => unit.state !== 'DONE' || !unit.acceptedSubmissionId)
    .map((unit) => ({
      id: unit.id,
      title: unit.title,
      status: unit.state,
      owner: unit.owner,
      acceptedSubmissionId: unit.acceptedSubmissionId ?? null,
    }));
  if (missingUnits.length > 0 || snapshot.units.length === 0) {
    return {
      ok: false,
      taskId: params.taskId,
      complete: false,
      error: {
        code: 'units_not_accepted',
        message: 'Every unit requires an accepted submission before finalization',
      },
      missingUnits,
      missingApprovals: [],
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: false,
    };
  }

  const principal = exactPrincipal(snapshot, params);

  const merged = mergeEvidence(paths, {
    taskId: params.taskId,
    requiredAgents: snapshot.requiredAgents,
    requireQa: reviewPolicy.qa.required,
    qaAgentId,
  });
  const mergedEvidence = readMergedEvidence(paths, params.taskId);
  const security = resolveSecurityReadiness(
    mergedEvidence,
    reviewPolicy.security.required,
    requiredSecurityAgentIds,
  );
  const missingApprovals = [
    ...(reviewPolicy.qa.required && !merged?.qaVerificationComplete ? ['qa'] : []),
    ...(!security.complete ? ['security'] : []),
  ];
  if (!merged?.complete || missingApprovals.length > 0) {
    return {
      ok: false,
      taskId: params.taskId,
      complete: false,
      error: {
        code: missingApprovals.length > 0 ? 'approval_required' : 'evidence_incomplete',
        message: missingApprovals.length > 0
          ? `Accepted review evidence is required: ${missingApprovals.join(', ')}`
          : 'Accepted evidence from every required agent is required',
      },
      missingAgents: merged?.missingAgents ?? snapshot.requiredAgents,
      missingUnits: merged?.missingUnits ?? missingUnits,
      missingApprovals,
      qaAgentId,
      qaVerificationComplete: merged?.qaVerificationComplete ?? false,
      security,
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: false,
      steps: [{ step: 'merge_evidence', result: merged }],
    };
  }

  const steps: Array<Record<string, unknown>> = [
    { step: 'merge_evidence', result: merged },
    { step: 'review_readiness', qaVerificationComplete: true, security },
  ];
  let current = snapshot;
  let finalizedThisCall = false;
  let committedFinalizeReceipt: CommandReceipt | null = null;

  if (snapshot.status === 'IN_PROGRESS') {
    const expectedRevision = params.expectedRevision ?? snapshot.revision;
    const finalizePayload = { qaAccepted: true, securityAccepted: true };
    const commandId = params.commandId ??
      deterministicCommandId('FINALIZE', params.taskId, expectedRevision, finalizePayload);
    const finalized = executeTaskCommand(paths, params.taskId, {
      operation: 'FINALIZE',
      commandId,
      expectedRevision,
      ...finalizePayload,
    }, principal);
    if (!finalized.ok) {
      return failedCommand(params.taskId, 'FINALIZE', finalized, {
        partialCommit: false,
        steps,
      });
    }
    current = finalized.snapshot;
    finalizedThisCall = finalized.outcome === 'committed';
    committedFinalizeReceipt = finalized.receipt;
    steps.push({
      step: 'task_finalize',
      commandId,
      revision: current.revision,
      outcome: finalized.outcome,
      receipt: finalized.receipt,
    });
  } else if (
    (snapshot.status === 'DONE_PENDING_REPORT' || snapshot.status === 'REPORTED') &&
    params.commandId
  ) {
    const expectedRevision = params.expectedRevision ?? Math.max(0, snapshot.revision - 1);
    const finalizePayload = { qaAccepted: true, securityAccepted: true };
    const finalized = executeTaskCommand(paths, params.taskId, {
      operation: 'FINALIZE',
      commandId: params.commandId,
      expectedRevision,
      ...finalizePayload,
    }, principal);
    if (!finalized.ok) {
      return failedCommand(params.taskId, 'FINALIZE', finalized, {
        partialCommit: false,
        steps,
      });
    }
    current = finalized.snapshot;
    committedFinalizeReceipt = finalized.receipt;
    steps.push({
      step: 'task_finalize',
      commandId: params.commandId,
      revision: current.revision,
      outcome: finalized.outcome,
      receipt: finalized.receipt,
    });
  } else if (snapshot.status !== 'DONE_PENDING_REPORT' && snapshot.status !== 'REPORTED') {
    return {
      ok: false,
      taskId: params.taskId,
      operation: 'FINALIZE',
      outcome: 'rejected',
      error: {
        code: 'illegal_transition',
        message: `FINALIZE is illegal from ${snapshot.status}`,
      },
      snapshotUnchanged: true,
      failedStepSnapshotUnchanged: true,
      partialCommit: false,
      steps,
    };
  }

  let report: Record<string, unknown> | null = null;
  if (params.autoReport !== false) {
    try {
      report = renderReport(paths, { taskId: params.taskId, recordEvents: false });
    } catch (error) {
      return {
        ok: false,
        taskId: params.taskId,
        operation: 'REPORT',
        outcome: 'failed',
        complete: true,
        finalized: current.status === 'DONE_PENDING_REPORT' || current.status === 'REPORTED',
        status: current.status,
        revision: current.revision,
        error: {
          code: 'report_render_failed',
          message: error instanceof Error ? error.message : String(error),
        },
        snapshotUnchanged: !finalizedThisCall,
        failedStepSnapshotUnchanged: true,
        partialCommit: finalizedThisCall,
        ...(committedFinalizeReceipt ? { committedReceipt: committedFinalizeReceipt } : {}),
        recoveryAction: {
          operation: 'REPORT',
          expectedRevision: current.revision,
          ...(params.reportCommandId ? { commandId: params.reportCommandId } : {}),
          rerenderRequired: true,
          retrySafe: true,
        },
        steps,
      };
    }
    const reportText = typeof report?.report === 'string' ? report.report : '';
    if (!reportText) {
      return {
        ok: false,
        taskId: params.taskId,
        complete: true,
        finalized: current.status === 'DONE_PENDING_REPORT' || current.status === 'REPORTED',
        error: { code: 'report_not_ready', message: 'Report rendering did not produce content' },
        snapshotUnchanged: !finalizedThisCall,
        failedStepSnapshotUnchanged: true,
        partialCommit: finalizedThisCall,
        steps,
      };
    }
    const reportDigest = digestValue(reportText);
    steps.push({ step: 'report_render', result: report, reportDigest });

    if (current.status === 'DONE_PENDING_REPORT' ||
        (current.status === 'REPORTED' && params.reportCommandId)) {
      const reportExpectedRevision = finalizedThisCall
        ? current.revision
        : params.expectedRevision ?? current.revision;
      const reportCommandId = params.reportCommandId ??
        deterministicCommandId('REPORT', params.taskId, reportExpectedRevision, { reportDigest });
      const reported = executeTaskCommand(paths, params.taskId, {
        operation: 'REPORT',
        commandId: reportCommandId,
        expectedRevision: reportExpectedRevision,
        reportDigest,
      }, exactPrincipal(current, params));
      if (!reported.ok) {
        return failedCommand(params.taskId, 'REPORT', reported, {
          partialCommit: finalizedThisCall,
          steps,
        });
      }
      current = reported.snapshot;
      steps.push({
        step: 'task_report',
        commandId: reportCommandId,
        reportDigest,
        revision: current.revision,
        outcome: reported.outcome,
        receipt: reported.receipt,
      });
    }
  }

  return {
    ok: true,
    taskId: params.taskId,
    requiredAgents: snapshot.requiredAgents,
    complete: true,
    missingAgents: [],
    missingUnits: [],
    missingApprovals: [],
    security,
    status: current.status,
    revision: current.revision,
    report,
    steps,
    nextAction: current.status === 'REPORTED'
      ? 'send final task report to the requesting channel/thread'
      : 'issue REPORT with the stored orchestrator binding',
  };
}