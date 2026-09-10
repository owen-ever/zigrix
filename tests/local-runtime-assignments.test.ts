import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { parseLocalRunManifest } from '../src/orchestration/local-runtime.js';

function manifest() {
  return { schemaVersion: 1, goalId: 'goal', taskId: 'task', unitId: 'unit',
    repositories: [{ path: '/repository', baseSha: 'a'.repeat(40) }], command: { executable: '/usr/bin/true' } };
}

describe('explicit local execution assignments', () => {
  it('defaults to no eligible reassignment targets, never an implicit self-restart', () => {
    const parsed = parseLocalRunManifest(manifest());
    expect(parsed.assignments).toEqual([]);
    expect(Object.isFrozen(parsed.assignments)).toBe(true);
    expect(parsed.assignments.find((entry) => entry.runtimeId === 'local-process')).toBeUndefined();
  });
  it('takes an immutable snapshot of explicitly configured runtime/owner pairs', () => {
    const assignments = [{ runtimeId: 'review-worker', ownerAgentId: 'worker-2' }];
    const parsed = parseLocalRunManifest({ ...manifest(), assignments });
    assignments[0].ownerAgentId = 'injected-owner';
    assignments.push({ runtimeId: 'injected-runtime', ownerAgentId: 'worker-3' });
    expect(parsed.assignments).toEqual([{ runtimeId: 'review-worker', ownerAgentId: 'worker-2' }]);
    expect(Object.isFrozen(parsed.assignments[0])).toBe(true);
    expect(Reflect.set(parsed.assignments[0], 'ownerAgentId', 'other-owner')).toBe(false);
    expect(Reflect.set(parsed, 'assignments', [])).toBe(false);
  });
  it.each([
    [{ runtimeId: '', ownerAgentId: 'owner' }],
    [{ runtimeId: '  ', ownerAgentId: 'owner' }],
    [{ runtimeId: 'runtime', ownerAgentId: '' }],
    [{ runtimeId: 'runtime', ownerAgentId: '  ' }],
    [{ runtimeId: 'runtime', ownerAgentId: 'owner\u0000' }],
    [{ runtimeId: 'same', ownerAgentId: 'owner-1' }, { runtimeId: 'same', ownerAgentId: 'owner-2' }],
    [{ runtimeId: 'runtime-1', ownerAgentId: 'same' }, { runtimeId: 'runtime-2', ownerAgentId: 'same' }],
    [{ runtimeId: 'runtime', ownerAgentId: 'owner', adapterId: 'another-adapter' }],
  ].map((assignments) => ({ assignments })))('rejects ambiguous, empty, or adapter-overriding assignment configuration', ({ assignments }) => {
    expect(() => parseLocalRunManifest({ ...manifest(), assignments })).toThrowError(ZodError);
  });
  it('does not resolve arbitrary unconfigured target IDs', () => {
    const parsed = parseLocalRunManifest({ ...manifest(), assignments: [{ runtimeId: 'configured', ownerAgentId: 'owner' }] });
    expect(parsed.assignments.find((entry) => entry.runtimeId === 'unknown')).toBeUndefined();
    expect(parsed.assignments.find((entry) => entry.runtimeId === 'configured')?.ownerAgentId).toBe('owner');
  });
});
