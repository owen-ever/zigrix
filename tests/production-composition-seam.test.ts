import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

describe('production canonical control-plane surface', () => {
  it('exposes the Goal CLI without falling back to legacy task dispatch', () => {
    const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-product-seam-'));
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', entrypoint, 'goal', 'list', '--json'], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, HOME: home, NODE_ENV: 'test' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([]);
      expect(fs.existsSync(path.join(home, '.zigrix'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('requires explicit completion confirmation before provisioning or mutating local authority', () => {
    const entrypoint = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'zigrix-approval-seam-'));
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', entrypoint, 'goal', 'approve', 'goal', 'task',
        '--proposal', 'proposal', '--expected-revision', '0', '--json'], {
        encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: home, NODE_ENV: 'test' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(fs.existsSync(path.join(home, '.zigrix'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
