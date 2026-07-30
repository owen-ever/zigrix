import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runConfigure } from '../src/configure.js';
import { loadConfig, writeDefaultConfig } from '../src/config/load.js';

describe('configure', () => {
  let tmpDir: string;
  let zigrixHome: string;
  let configPath: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-configure-test-'));
    zigrixHome = path.join(tmpDir, '.zigrix');
    process.env.HOME = tmpDir;
    configPath = writeDefaultConfig(true);
  });

  afterEach(() => {
    Object.assign(process.env, originalEnv);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('throws when zigrix is not initialized', async () => {
    fs.rmSync(zigrixHome, { recursive: true, force: true });
    await expect(runConfigure({ silent: true, yes: true })).rejects.toThrow(/not initialized/);
  });

  it('runs the native rules, workspace, and PATH sections in --yes mode', async () => {
    const result = await runConfigure({ silent: true, yes: true });

    expect(result.ok).toBe(true);
    expect(result.action).toBe('configure');
    expect(result.configPath).toBe(configPath);
    expect(result.sections).toEqual(['rules', 'workspace', 'path']);
    expect(result.pathResult).not.toBeNull();
  });

  it.each(['skills', 'agents'])('rejects unsupported %s configure section clearly', async (section) => {
    await expect(runConfigure({ sections: [section], silent: true, yes: true }))
      .rejects.toThrow(/unsupported configure section: .*Supported sections: rules, workspace, path/);
  });

  it('reconfigures only the requested native section', async () => {
    const result = await runConfigure({
      sections: ['path'],
      silent: true,
      yes: true,
    });

    expect(result.ok).toBe(true);
    expect(result.sections).toEqual(['path']);
    expect(result.pathResult).not.toBeNull();
    expect(result.rulesCopied).toEqual([]);
    expect(result.workspaceChanged).toBe(false);
  });

  it('sets projects base dir when the workspace section is requested', async () => {
    const newBase = path.join(tmpDir, 'my-projects');
    const result = await runConfigure({
      sections: ['workspace'],
      projectsBaseDir: newBase,
      silent: true,
      yes: true,
    });

    expect(result.ok).toBe(true);
    expect(result.workspaceChanged).toBe(true);
    expect(loadConfig().config.workspace.projectsBaseDir).toBe(path.resolve(newBase));
  });

  it('seeds project rules once and preserves them on repeat configuration', async () => {
    const projectDir = path.join(tmpDir, 'project');
    const sourceRulesDir = path.join(projectDir, 'rules');
    fs.mkdirSync(sourceRulesDir, { recursive: true });
    fs.writeFileSync(path.join(sourceRulesDir, 'native.md'), '# Native rule\n');

    const first = await runConfigure({ sections: ['rules'], projectDir, silent: true, yes: true });
    const second = await runConfigure({ sections: ['rules'], projectDir, silent: true, yes: true });

    expect(first.rulesCopied).toEqual(['native.md']);
    expect(second.rulesCopied).toEqual([]);
    expect(second.rulesSkipped).toEqual(['native.md']);
    expect(fs.readFileSync(path.join(zigrixHome, 'rules', 'native.md'), 'utf8')).toBe('# Native rule\n');
  });

  it('is idempotent for native configuration', async () => {
    const first = await runConfigure({ silent: true, yes: true });
    const second = await runConfigure({ silent: true, yes: true });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.workspaceChanged).toBe(false);
    expect(second.rulesCopied).toEqual([]);
  });
});
