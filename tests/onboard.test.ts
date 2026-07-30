import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { checkZigrixInPath, runOnboard, seedRules } from '../src/onboard.js';

describe('native onboarding', () => {
  const originalHome = process.env.HOME;
  let tempDir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it('creates native state and rules without accessing OpenClaw', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-onboard-'));
    process.env.HOME = tempDir;
    vi.spyOn(os, 'homedir').mockReturnValue(tempDir);
    const originalExists = fs.existsSync;
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => {
      if (String(target).toLowerCase().includes('openclaw')) throw new Error('OpenClaw filesystem access');
      return originalExists(target);
    });
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, options?: any) => {
      if (String(target).toLowerCase().includes('openclaw')) throw new Error('OpenClaw filesystem access');
      return originalRead(target, options);
    }) as typeof fs.readFileSync);

    const result = await runOnboard({ yes: true, silent: true });

    expect(result.ok).toBe(true);
    expect(result.checks.stateReady).toBe(true);
    expect(result.checks.rulesReady).toBe(true);
    expect(fs.existsSync(result.paths.rulesDir)).toBe(true);
    expect('skillsResult' in result).toBe(false);
    expect('openclawDetected' in result).toBe(false);
  });

  it('preserves a native codex/claude registry and is idempotent', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-onboard-'));
    process.env.HOME = tempDir;
    vi.spyOn(os, 'homedir').mockReturnValue(tempDir);
    const baseDir = path.join(tempDir, '.zigrix');
    const config = buildDefaultConfig(baseDir) as any;
    config.agents.registry = {
      coordinator: { label: 'Coordinator', role: 'orchestrator', runtime: 'codex', enabled: true, metadata: {} },
      reviewer: { label: 'Reviewer', role: 'qa', runtime: 'claude', enabled: true, metadata: {} },
    };
    config.agents.orchestration = { participants: ['coordinator', 'reviewer'], excluded: [], orchestratorId: 'coordinator' };
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'zigrix.config.json'), JSON.stringify(config));

    const first = await runOnboard({ yes: true, silent: true });
    const second = await runOnboard({ yes: true, silent: true });
    const persisted = JSON.parse(fs.readFileSync(first.configPath, 'utf8'));

    expect(first.rulesCopied.length).toBeGreaterThan(0);
    expect(second.rulesCopied).toHaveLength(0);
    expect(second.rulesSkipped.length).toBeGreaterThan(0);
    expect(persisted.agents.registry.coordinator.runtime).toBe('codex');
    expect(persisted.agents.registry.reviewer.runtime).toBe('claude');
    expect(persisted.agents.registry).toHaveProperty('coordinator');
    expect(persisted.agents.registry).toHaveProperty('reviewer');
  });
});

describe('native rule and PATH helpers', () => {
  it('seeds rules without replacing existing files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-rules-'));
    try {
      const source = path.join(root, 'source');
      const target = path.join(root, 'target');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'default.md'), '# default');
      expect(seedRules(source, target).copied).toEqual(['default.md']);
      expect(seedRules(source, target).skipped).toEqual(['default.md']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('recognizes Zigrix in a stable PATH location', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-native-path-'));
    try {
      fs.writeFileSync(path.join(root, 'zigrix'), '#!/bin/sh\n', { mode: 0o755 });
      expect(checkZigrixInPath({ _overrideStablePaths: [root] })).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
