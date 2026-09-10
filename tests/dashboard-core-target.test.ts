import { describe, expect, it } from 'vitest';
import { validateDashboardCommandAcknowledgement, validateDashboardObservableEffectProof } from '../src/state/dashboard-commands.js';

const commandId = '10000000-0000-4000-8000-000000000001';
const targetCore = { kind: 'task_plan', goalId: 'goal', taskId: 'task', version: 1 };
const acknowledgement = {
  commandId, consumerId: 'core-owner-metadata', consumerGeneration: 1,
  dispatchId: null, dispatchGeneration: null, targetCore,
  acknowledgementId: 'receipt', outcome: 'rejected', acknowledgedAt: '2026-09-06T12:00:00.000Z', effectProof: null,
};

describe('explicit canonical core command targets', () => {
  it('represents a core consumer without fabricating a runtime dispatch identity', () => {
    expect(validateDashboardCommandAcknowledgement(acknowledgement)).toEqual(acknowledgement);
  });
  it('rejects mixed core/runtime identities and absent target authority', () => {
    expect(() => validateDashboardCommandAcknowledgement({ ...acknowledgement, dispatchId: 'dispatch', dispatchGeneration: 1 })).toThrow();
    const { targetCore: _targetCore, ...missing } = acknowledgement;
    expect(() => validateDashboardCommandAcknowledgement(missing)).toThrow();
  });
  it('binds observable core effects to the exact canonical version', () => {
    const proof = { schemaVersion: 1, commandId, requestHash: 'a'.repeat(64), commandRevision: 2,
      goalId: 'goal', committedGoalRevision: 4, consumerId: 'core-owner-metadata', consumerGeneration: 1,
      dispatchId: null, dispatchGeneration: null, targetCore, effectOperationId: 'operation', effectEventId: '4', evidenceHash: 'b'.repeat(64) };
    expect(validateDashboardObservableEffectProof(proof)).toEqual(proof);
    expect(() => validateDashboardObservableEffectProof({ ...proof, targetCore: { ...targetCore, version: -1 } })).toThrow();
  });
});
