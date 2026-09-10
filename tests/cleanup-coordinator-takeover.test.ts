import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

// Real canonical stores, ActorContextAuthority, EventSequencer and descriptor-bound Git.
// The fixture crashes at exact durable boundaries; no sleeps or timing-based polling.
describe('canonical Coordinator takeover of active cleanup claims', () => {
  it('rejects cleanup before genuine Task completion approval at the production authority', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'tests/fixtures/cleanup-takeover.ts', 'before_approval',
    ], { timeout: 600_000, maxBuffer: 1024 * 1024 });
    expect(JSON.parse(stdout)).toEqual({ mode: 'before_approval', denied: true });
  }, 610_000);

  it.each(['approval_boundaries', 'unapproved_claim'])(
    'rejects %s without physical removal through the production boundary', async (mode) => {
      const { stdout } = await promisify(execFile)(process.execPath, [
        '--import', 'tsx', 'tests/fixtures/cleanup-takeover.ts', mode,
      ], { timeout: 600_000, maxBuffer: 1024 * 1024 });
      expect(JSON.parse(stdout)).toEqual({ mode, denied: true });
    }, 610_000,
  );

  it.each([
    'present', 'removed', 'retained', 'dirty', 'changed', 'foreign',
    'lease', 'rebind_prepared_journal', 'rebind_goal_commit',
  ])('reconciles %s without repeating removal or admitting displaced authority', async (mode) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'tests/fixtures/cleanup-takeover.ts', mode,
    ], { timeout: 600_000, maxBuffer: 1024 * 1024 });
    expect(JSON.parse(stdout)).toEqual({
      mode,
      status: mode === 'removed' ? 'cleaned' : 'cleanup_blocked',
      removals: ['removed', 'retained'].includes(mode) ? 1 : 0,
      claimHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  }, 610_000);
});
