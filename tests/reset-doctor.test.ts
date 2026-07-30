import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { LegacyConfigRequiresReonboardError, loadConfig } from '../src/config/load.js';
import { gatherDoctor } from '../src/doctor.js';
import { resolvePaths } from '../src/state/paths.js';
import { createTask, listTasks } from '../src/state/tasks.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeBin = process.execPath;

function sourceCliArgs(...args: string[]): string[] {
  return ['--import', 'tsx', 'src/index.ts', ...args];
}

function nativeConfig(baseDir: string) {
  const config = buildDefaultConfig(baseDir) as any;
  config.agents = {
    registry: {
      'orch-native': { label: 'orch-native', role: 'orchestrator', runtime: 'codex', enabled: true, metadata: {} },
      'qa-native': { label: 'qa-native', role: 'qa', runtime: 'claude', enabled: true, metadata: {} },
    },
    orchestration: {
      participants: ['orch-native', 'qa-native'],
      excluded: [],
      orchestratorId: 'orch-native',
    },
  };
  return config;
}

describe('doctor and reset flows', () => {
  it('reports static readiness and a failed live probe for initialized state', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-doctor-'));
    const originalHome = process.env.HOME;
    process.env.HOME = tmpBase;
    try {
      const configHome = path.join(tmpBase, '.zigrix');
      fs.mkdirSync(configHome, { recursive: true });
      fs.writeFileSync(path.join(configHome, 'zigrix.config.json'), JSON.stringify(nativeConfig(configHome), null, 2));
      fs.mkdirSync(path.join(configHome, 'rules'), { recursive: true });
      fs.writeFileSync(path.join(configHome, 'rules', 'native.md'), '# native\n');

      const loaded = loadConfig();
      const payload = await gatherDoctor(loaded, resolvePaths(loaded.config));

      expect(payload.summary).toMatchObject({ ready: false });
      expect(payload).toMatchObject({
        providerRegistry: { configured: 2, runtimes: ['claude', 'codex'], supportedRuntimes: ['codex', 'claude'], ready: true },
        orchestrator: { id: 'orch-native', eligible: true, presentInRegistry: true },
      });
      expect(payload.static.every((check) => check.status !== 'fail')).toBe(true);
      expect(payload.live.some((check) => check.status === 'fail')).toBe(true);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('keeps static readiness independent from provider coverage warnings', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-doctor-coverage-'));
    const configHome = path.join(tmpRoot, '.zigrix');
    fs.mkdirSync(configHome, { recursive: true });
    fs.writeFileSync(path.join(configHome, 'zigrix.config.json'), JSON.stringify(nativeConfig(configHome), null, 2));

    const originalHome = process.env.HOME;
    process.env.HOME = tmpRoot;
    try {
      const loaded = loadConfig();
      const payload = await gatherDoctor(loaded, resolvePaths(loaded.config));
      const warnings = (payload.summary as { warnings: string[] }).warnings.join(' ');

      expect(payload.static.every((check) => check.status !== 'fail')).toBe(true);
      expect(warnings).toContain("scale 'risky' has no eligible agents for required roles: security");
      expect(warnings).toContain("scale 'large' has no eligible agents for required roles: security, system");
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns a doctor report instead of crashing on invalid config', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-doctor-invalid-'));
    const configHome = path.join(tmpRoot, '.zigrix');
    fs.mkdirSync(configHome, { recursive: true });
    fs.writeFileSync(
      path.join(configHome, 'zigrix.config.json'),
      JSON.stringify({ paths: {
        baseDir: '~/broken-home', tasksDir: '~/broken-home/tasks', evidenceDir: '~/broken-home/tasks',
        promptsDir: '~/broken-home/prompts', eventsFile: '~/broken-home/tasks.jsonl', indexFile: '~/broken-home/index.json',
        runsDir: '~/broken-home/runs', rulesDir: '~/broken-home/rules',
      } }, null, 2),
    );

    const raw = execFileSync(nodeBin, sourceCliArgs('doctor', '--json'), {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, HOME: tmpRoot },
    });
    const payload = JSON.parse(raw) as { summary: { ready: boolean; warnings: string[] } };
    expect(payload.summary.ready).toBe(false);
    expect(payload.summary.warnings.join(' ')).toContain('Config load failed');
    expect(payload.summary.warnings.join(' ')).toContain('collides with tasksDir');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('requires explicit onboard backup and regeneration for a legacy config', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-reset-legacy-'));
    const configHome = path.join(tmpRoot, '.zigrix');
    const configPath = path.join(configHome, 'zigrix.config.json');
    fs.mkdirSync(configHome, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ ...nativeConfig(configHome), openclaw: {} }));

    expect(() => loadConfig({ configPath })).toThrow(LegacyConfigRequiresReonboardError);
    execFileSync(nodeBin, sourceCliArgs('onboard', '--yes'), {
      cwd: repoRoot,
      env: { ...process.env, HOME: tmpRoot },
    });

    expect(fs.existsSync(`${configPath}.pre-major.bak`)).toBe(true);
    expect(loadConfig({ configPath }).config).toBeTruthy();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('resets config/template and native runtime state through the current CLI entrypoint', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-reset-'));
    const env = { ...process.env, HOME: tmpRoot };

    execFileSync(nodeBin, sourceCliArgs('onboard', '--yes'), { cwd: repoRoot, env });
    execFileSync(nodeBin, sourceCliArgs('template', 'set', 'workerPrompt', '--body', 'custom-body'), { cwd: repoRoot, env });
    const changed = JSON.parse(execFileSync(nodeBin, sourceCliArgs('template', 'get', 'workerPrompt', '--json'), {
      cwd: repoRoot, encoding: 'utf8', env,
    })) as { body: string };
    expect(changed.body).toBe('custom-body');
    execFileSync(nodeBin, sourceCliArgs('template', 'reset', 'workerPrompt', '--yes'), { cwd: repoRoot, env });
    const resetTemplate = JSON.parse(execFileSync(nodeBin, sourceCliArgs('template', 'get', 'workerPrompt', '--json'), {
      cwd: repoRoot, encoding: 'utf8', env,
    })) as { body: string };
    expect(resetTemplate.body).not.toBe('custom-body');

    const originalHome = process.env.HOME;
    process.env.HOME = tmpRoot;
    try {
      const loaded = loadConfig();
      const paths = resolvePaths(loaded.config);
      const created = createTask(paths, {
        commandId: 'reset-doctor-create-401', taskId: 'TASK-20260713-401', title: 'reset me', description: 'state reset',
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(`${created.error.code}: ${created.error.message}`);
      expect(listTasks(paths)).toHaveLength(1);
      execFileSync(nodeBin, sourceCliArgs('reset', 'state', '--yes'), { cwd: repoRoot, env });
      expect(listTasks(paths)).toHaveLength(0);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
