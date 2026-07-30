import fs from 'node:fs';

import { resolveAbsolutePath } from './config/defaults.js';
import { loadConfig, writeConfigFile } from './config/load.js';
import type { ZigrixConfig } from './config/schema.js';
import {
  ensureOrchestratorId,
  ensureZigrixInPath,
  resolveRuleSeedSource,
  seedRules,
  type PathStabilizeResult,
} from './onboard.js';
import { resolvePaths } from './state/paths.js';

export interface ConfigureResult {
  ok: boolean;
  action: string;
  configPath: string;
  sections: string[];
  rulesCopied: string[];
  rulesSkipped: string[];
  pathResult: PathStabilizeResult | null;
  workspaceChanged: boolean;
  warnings: string[];
}

export interface RunConfigureOptions {
  sections?: string[];
  yes?: boolean;
  projectDir?: string;
  projectsBaseDir?: string;
  orchestratorId?: string;
  silent?: boolean;
}

const ALL_SECTIONS = ['rules', 'workspace', 'path'] as const;
type Section = (typeof ALL_SECTIONS)[number];

export async function runConfigure(options: RunConfigureOptions): Promise<ConfigureResult> {
  const warnings: string[] = [];
  const log = (message: string) => { if (!options.silent) console.log(message); };
  const loaded = loadConfig();
  if (!loaded.configPath || !fs.existsSync(loaded.configPath)) {
    throw new Error('zigrix not initialized. Run `zigrix onboard` first.');
  }

  const invalidSections = (options.sections ?? []).filter((section) => !ALL_SECTIONS.includes(section as Section));
  if (invalidSections.length > 0) {
    throw new Error(`unsupported configure section: ${invalidSections.join(', ')}. Supported sections: ${ALL_SECTIONS.join(', ')}`);
  }
  const sections: Section[] = options.sections?.length ? [...new Set(options.sections)] as Section[] : [...ALL_SECTIONS];
  let config = structuredClone(loaded.config) as ZigrixConfig;
  let configDirty = false;
  let workspaceChanged = false;
  let rulesCopied: string[] = [];
  let rulesSkipped: string[] = [];
  let pathResult: PathStabilizeResult | null = null;

  if (options.orchestratorId) {
    const result = ensureOrchestratorId(config, options.orchestratorId);
    config = result.config;
    configDirty ||= result.changed;
    if (result.warning) warnings.push(result.warning);
    if (result.changed) log(`✅ Orchestrator set to: ${config.agents.orchestration.orchestratorId}`);
  }

  if (sections.includes('workspace') && options.projectsBaseDir) {
    const workspace = resolveAbsolutePath(options.projectsBaseDir);
    if (config.workspace.projectsBaseDir !== workspace) {
      config.workspace.projectsBaseDir = workspace;
      configDirty = true;
      workspaceChanged = true;
      log(`✅ Projects base dir set to: ${workspace}`);
    }
  }

  if (sections.includes('rules')) {
    const seed = resolveRuleSeedSource(options.projectDir);
    if (seed.sourceDir) {
      ({ copied: rulesCopied, skipped: rulesSkipped } = seedRules(seed.sourceDir, resolvePaths(config).rulesDir));
      if (rulesCopied.length > 0) log(`✅ Rules added: ${rulesCopied.join(', ')}`);
      if (rulesSkipped.length > 0) log(`⏭️  Rules unchanged: ${rulesSkipped.join(', ')}`);
    } else {
      warnings.push('No bundled rule templates available. Rules seeding skipped.');
    }
  }

  if (sections.includes('path')) {
    pathResult = ensureZigrixInPath();
    if (pathResult.warning) warnings.push(pathResult.warning);
  }
  if (configDirty) writeConfigFile(loaded.configPath, config);

  return {
    ok: true,
    action: 'configure',
    configPath: loaded.configPath,
    sections,
    rulesCopied,
    rulesSkipped,
    pathResult,
    workspaceChanged,
    warnings,
  };
}
