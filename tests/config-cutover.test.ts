import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import {
  createPreMajorConfigBackup,
  LegacyConfigRequiresReonboardError,
  loadConfig,
} from '../src/config/load.js';
import { zigrixConfigJsonSchema, zigrixConfigSchema } from '../src/config/schema.js';

const temporaryDirectories: string[] = [];
function sourceCliArgs(...args: string[]): string[] {
  return ['--import', 'tsx', 'src/index.ts', ...args];
}


function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-config-cutover-'));
  temporaryDirectories.push(directory);
  return directory;
}

function writeConfig(config: unknown): string {
  const directory = temporaryDirectory();
  const configPath = path.join(directory, 'zigrix.config.json');
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
  return configPath;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('OpenClaw config cutover', () => {
  it.each([
    ['top-level `openclaw` configuration', { ...buildDefaultConfig('/tmp/zigrix'), openclaw: {} }],
    [
      'an agent with runtime `openclaw`',
      {
        ...buildDefaultConfig('/tmp/zigrix'),
        agents: {
          registry: {
            worker: {
              label: 'worker',
              role: 'backend',
              runtime: 'openclaw',
              enabled: true,
              metadata: {},
            },
          },
          orchestration: { participants: [], excluded: [], orchestratorId: 'orchestrator' },
        },
      },
    ],
  ])('detects %s before ordinary schema validation', (reason, legacyConfig) => {
    try {
      loadConfig({ configPath: writeConfig(legacyConfig) });
      throw new Error('expected legacy configuration rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(LegacyConfigRequiresReonboardError);
      expect((error as LegacyConfigRequiresReonboardError).code).toBe('legacy_config_requires_reonboard');
      expect((error as Error).message).toContain(reason);
      expect((error as Error).message).toMatch(/OpenClaw integration has been removed/);
      expect((error as Error).message).toContain('zigrix onboard');
      expect((error as Error).message).toMatch(/legacy Tasks remain available read-only/);
    }
  });

  it('accepts codex and claude runtimes while rejecting arbitrary and OpenClaw runtimes', () => {
    for (const runtime of ['codex', 'claude']) {
      expect(() => zigrixConfigSchema.parse({
        ...buildDefaultConfig('/tmp/zigrix'),
        agents: {
          registry: {
            worker: { label: 'worker', role: 'backend', runtime, enabled: true, metadata: {} },
          },
          orchestration: { participants: [], excluded: [], orchestratorId: 'orchestrator' },
        },
      })).not.toThrow();
    }

    for (const runtime of ['openclaw', 'arbitrary']) {
      expect(() => zigrixConfigSchema.parse({
        ...buildDefaultConfig('/tmp/zigrix'),
        agents: {
          registry: {
            worker: { label: 'worker', role: 'backend', runtime, enabled: true, metadata: {} },
          },
          orchestration: { participants: [], excluded: [], orchestratorId: 'orchestrator' },
        },
      })).toThrow();
    }
  });

  it('keeps the root schema closed and removes OpenClaw from the JSON schema', () => {
    expect(() => zigrixConfigSchema.parse({ ...buildDefaultConfig('/tmp/zigrix'), unknown: true }))
      .toThrow(/unrecognized/i);
    expect(zigrixConfigJsonSchema.required).not.toContain('openclaw');
    expect(zigrixConfigJsonSchema.properties).not.toHaveProperty('openclaw');
    expect(zigrixConfigJsonSchema.properties.agents.properties.registry.additionalProperties.properties.runtime)
      .toEqual({ type: 'string', enum: ['codex', 'claude'] });
  });

  it('preserves an existing pre-major backup while regenerating a clean config', () => {
    const configPath = writeConfig({ legacy: 'first version' });
    const backupPath = `${configPath}.pre-major.bak`;

    expect(createPreMajorConfigBackup(configPath)).toBe(backupPath);
    fs.writeFileSync(configPath, JSON.stringify(buildDefaultConfig('/tmp/clean-zigrix')), 'utf8');

    expect(createPreMajorConfigBackup(configPath)).toBeNull();
    expect(JSON.parse(fs.readFileSync(backupPath, 'utf8'))).toEqual({ legacy: 'first version' });
    expect(zigrixConfigSchema.parse(JSON.parse(fs.readFileSync(configPath, 'utf8')))).toBeTruthy();
  });

  it('maps legacy config rejection to exit 2 while task not found remains exit 4', () => {
    const legacyHome = temporaryDirectory();
    const legacyConfigDir = path.join(legacyHome, '.zigrix');
    fs.mkdirSync(legacyConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyConfigDir, 'zigrix.config.json'),
      JSON.stringify({ ...buildDefaultConfig(legacyConfigDir), openclaw: {} }),
      'utf8',
    );
    const legacy = spawnSync(process.execPath, sourceCliArgs('config', 'get', '--json'), {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, HOME: legacyHome },
    });
    expect(legacy.status).toBe(2);

    const cleanHome = temporaryDirectory();
    const cleanConfigDir = path.join(cleanHome, '.zigrix');
    fs.mkdirSync(cleanConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(cleanConfigDir, 'zigrix.config.json'),
      JSON.stringify(buildDefaultConfig(cleanConfigDir)),
      'utf8',
    );
    const missing = spawnSync(process.execPath, sourceCliArgs('task', 'status', 'missing', '--json'), {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, HOME: cleanHome },
    });
    expect(missing.status).toBe(4);
  });
});
