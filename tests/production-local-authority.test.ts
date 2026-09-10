import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigSchema } from '../src/config/schema.js';
import { createLocalControlPlane } from '../src/orchestration/local-control-plane.js';
import { resolvePaths } from '../src/state/paths.js';

describe('local production service authority', () => {
  it('recovers its private authority and Goal while rejecting effectful No-Adapter commands', () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-local-authority-'));
    try {
      const paths = resolvePaths(zigrixConfigSchema.parse(buildDefaultConfig(path.join(root, 'home', '.zigrix'))));
      const now = () => new Date('2026-09-06T12:00:00.000Z');
      const first = createLocalControlPlane({ paths, now });
      const creationId = randomUUID();
      const created = first.createGoal('service-authority', 'actual-coordinator', creationId);
      const privateBytes = fs.readFileSync(first.authority.credentialsPath);
      expect(fs.statSync(first.authority.credentialsPath).mode & 0o777).toBe(0o600);
      const recovered = createLocalControlPlane({ paths, now });
      expect(fs.readFileSync(recovered.authority.credentialsPath)).toEqual(privateBytes);
      expect(recovered.list()).toEqual([created]);
      expect(recovered.createGoal('service-authority', 'actual-coordinator', creationId)).toEqual(created);
      for (const kind of ['pause', 'resume', 'retry', 'reassign_runtime', 'follow_up'] as const) expect(recovered.dashboard.capabilities()[kind].enabled).toBe(false);
      expect(recovered.dashboard.capabilities().reassign_owner.enabled).toBe(true);
      expect(() => recovered.submitDashboard({ schemaVersion: 1, commandId: randomUUID(), goalId: created.goalId,
        taskId: null, expectedRevision: created.revision, kind: 'pause', payload: {} })).toThrow(/capability_unsupported/);
      expect(recovered.inspect(created.goalId).goal).toEqual(created);
      expect(recovered.verify(created.goalId, 'missing-task', created.revision)).toMatchObject({ eligible: false, code: 'task_not_member' });
      const rejectedProposal = randomUUID();
      expect(() => recovered.propose(created.goalId, 'missing-task', created.revision, rejectedProposal)).toThrow();
      expect(recovered.coordinator.getOutcome(created.goalId, rejectedProposal)).toMatchObject({ status: 'rejected', code: 'task_not_member' });
      expect(recovered.inspect(created.goalId).goal).toEqual(created);
      const coordinator = recovered.authority.issue({ operationId: randomUUID(), goalId: created.goalId,
        allowedOperation: 'approve_completion', expectedGoalRevision: created.revision });
      expect(coordinator).toMatchObject({ actorKind: 'coordinator', principalId: 'actual-coordinator', bindingGeneration: 1 });
      expect(() => recovered.authority.administrator(created.goalId, 'approve_completion', randomUUID())).toThrow();
      fs.chmodSync(recovered.authority.credentialsPath, 0o644);
      expect(() => createLocalControlPlane({ paths, now })).toThrow(/owner-only/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});
