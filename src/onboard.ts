import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveAbsolutePath } from './config/defaults.js';
import {
  LegacyConfigRequiresReonboardError,
  loadConfig,
  writeConfigFile,
  writeDefaultConfig,
} from './config/load.js';
import type { ZigrixConfig } from './config/schema.js';
import { ensureBaseState, resolvePaths, type ZigrixPaths } from './state/paths.js';
import { rebuildIndex } from './state/tasks.js';

export interface PathStabilizeResult {
  alreadyInPath: boolean;
  symlinkCreated: boolean;
  symlinkPath: string | null;
  warning: string | null;
}

export interface OnboardResult {
  ok: boolean;
  action: string;
  baseDir: string;
  workspaceBaseDir: string;
  configPath: string;
  paths: ZigrixPaths;
  rulesCopied: string[];
  rulesSkipped: string[];
  pathStabilized: PathStabilizeResult;
  warnings: string[];
  checks: {
    zigrixInPath: boolean;
    stateReady: boolean;
    rulesReady: boolean;
  };
}

export interface RunOnboardOptions {
  yes?: boolean;
  projectDir?: string;
  projectsBaseDir?: string;
  orchestratorId?: string;
  silent?: boolean;
}

export function resolveBundledRulesDir(): string | null {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    let dir = path.dirname(thisFile);
    for (let i = 0; i < 5; i++) {
      const candidate = path.join(dir, 'rules', 'defaults');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
      dir = path.dirname(dir);
    }
  } catch {
    // Bundled rules are optional for development checkouts.
  }
  return null;
}

export function resolveRuleSeedSource(projectDir?: string): {
  sourceDir: string | null;
  source: 'external' | 'bundled' | 'none';
  searched: string[];
} {
  const searched: string[] = [];
  const base = projectDir?.trim();
  if (base) {
    const resolvedBase = resolveAbsolutePath(base);
    const candidates = [path.join(resolvedBase, 'rules', 'defaults'), path.join(resolvedBase, 'rules')];
    searched.push(...candidates);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return { sourceDir: candidate, source: 'external', searched };
      }
    }
  }

  const bundled = resolveBundledRulesDir();
  return bundled
    ? { sourceDir: bundled, source: 'bundled', searched }
    : { sourceDir: null, source: 'none', searched };
}

export function seedRules(sourceDir: string, targetDir: string): {
  copied: string[];
  skipped: string[];
  source: string;
} {
  const copied: string[] = [];
  const skipped: string[] = [];
  let effectiveSource = sourceDir;
  if (!fs.existsSync(sourceDir)) {
    const bundled = resolveBundledRulesDir();
    if (!bundled) return { copied, skipped, source: 'none' };
    effectiveSource = bundled;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of fs.readdirSync(effectiveSource).filter((name) => name.endsWith('.md'))) {
    const destination = path.join(targetDir, file);
    if (fs.existsSync(destination)) skipped.push(file);
    else {
      fs.copyFileSync(path.join(effectiveSource, file), destination);
      copied.push(file);
    }
  }
  return { copied, skipped, source: effectiveSource === sourceDir ? 'external' : 'bundled' };
}

export const STABLE_SHELL_PATHS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

export function checkZigrixInPath(opts?: { _overrideStablePaths?: string[] }): boolean {
  for (const dir of opts?._overrideStablePaths ?? STABLE_SHELL_PATHS) {
    try {
      if (fs.existsSync(path.join(dir, 'zigrix'))) return true;
    } catch {
      // Skip inaccessible directories.
    }
  }
  return false;
}

export function resolveZigrixBin(): string | null {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const distEntry = path.join(path.dirname(thisFile), 'index.js');
    if (fs.existsSync(distEntry)) return distEntry;

    let dir = path.dirname(thisFile);
    for (let i = 0; i < 5; i++) {
      const packagePath = path.join(dir, 'package.json');
      if (fs.existsSync(packagePath)) {
        const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8')) as { bin?: { zigrix?: string } };
        const bin = pkg.bin?.zigrix;
        if (bin) {
          const candidate = path.resolve(dir, bin);
          if (fs.existsSync(candidate)) return candidate;
        }
        break;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // Installation discovery is best effort.
  }
  return null;
}

export function findSystemBinDir(): string | null {
  for (const dir of ['/usr/local/bin', '/usr/bin']) {
    try {
      if (fs.existsSync(dir)) {
        fs.accessSync(dir, fs.constants.W_OK);
        return dir;
      }
    } catch {
      // Try the next stable directory.
    }
  }
  return null;
}

export function findUserBinDir(): string {
  const home = process.env.HOME ?? '~';
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    try {
      if (dir.startsWith(home) && fs.existsSync(dir)) {
        fs.accessSync(dir, fs.constants.W_OK);
        return dir;
      }
    } catch {
      // Continue to the standard user-local location.
    }
  }
  return path.join(home, '.local', 'bin');
}

function samePath(source: string, target: string): boolean {
  try {
    return path.resolve(source) === path.resolve(fs.realpathSync(target));
  } catch {
    return false;
  }
}

export function ensureZigrixInPath(opts?: {
  _overrideSystemBinDir?: string | null;
  _overrideStablePaths?: string[];
}): PathStabilizeResult {
  if (checkZigrixInPath({ _overrideStablePaths: opts?._overrideStablePaths })) {
    return { alreadyInPath: true, symlinkCreated: false, symlinkPath: null, warning: null };
  }
  const entry = resolveZigrixBin();
  if (!entry) {
    return { alreadyInPath: false, symlinkCreated: false, symlinkPath: null, warning: 'Could not locate zigrix entry point. Ensure zigrix is installed via npm.' };
  }

  const systemDir = opts && '_overrideSystemBinDir' in opts ? opts._overrideSystemBinDir : findSystemBinDir();
  const destinationDir = systemDir ?? findUserBinDir();
  const symlinkPath = path.join(destinationDir, 'zigrix');
  if (samePath(entry, symlinkPath)) {
    return { alreadyInPath: true, symlinkCreated: false, symlinkPath: null, warning: null };
  }

  try {
    fs.mkdirSync(destinationDir, { recursive: true });
    try { fs.unlinkSync(symlinkPath); } catch { /* absent destination */ }
    fs.symlinkSync(entry, symlinkPath);
    fs.chmodSync(symlinkPath, 0o755);
  } catch (error) {
    return {
      alreadyInPath: false,
      symlinkCreated: false,
      symlinkPath: null,
      warning: `Failed to create zigrix symlink at ${symlinkPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const inPath = (process.env.PATH ?? '').split(path.delimiter).some((dir) => path.resolve(dir) === path.resolve(destinationDir));
  return {
    alreadyInPath: false,
    symlinkCreated: true,
    symlinkPath,
    warning: systemDir || inPath ? null : `Created zigrix at ${symlinkPath}, but ${destinationDir} is not in your PATH. Add it:\n  export PATH="${destinationDir}:$PATH"`,
  };
}

export function ensureOrchestratorId(config: ZigrixConfig, preferredId?: string): {
  config: ZigrixConfig;
  changed: boolean;
  warning?: string;
} {
  const next = structuredClone(config);
  const participants = new Set(next.agents.orchestration.participants);
  const excluded = new Set(next.agents.orchestration.excluded);
  const participantMode = participants.size > 0;
  const eligible = Object.entries(next.agents.registry)
    .filter(([id, agent]) => agent.enabled && agent.role === 'orchestrator' && !excluded.has(id) && (!participantMode || participants.has(id)))
    .map(([id]) => id)
    .sort();
  const requested = preferredId?.trim();
  if (requested && !eligible.includes(requested)) {
    return { config: next, changed: false, warning: `requested orchestrator '${requested}' is not eligible (eligible: ${eligible.join(', ') || 'none'})` };
  }
  const selected = requested || (eligible.includes(next.agents.orchestration.orchestratorId) ? next.agents.orchestration.orchestratorId : eligible[0]);
  if (!selected) return { config: next, changed: false, warning: 'no eligible orchestrator role agent found. Add one with `zigrix agent add` before selecting an orchestrator.' };
  const changed = next.agents.orchestration.orchestratorId !== selected;
  next.agents.orchestration.orchestratorId = selected;
  return { config: next, changed };
}

function ensureConfig(): { configPath: string } {
  try {
    const existing = loadConfig({});
    if (existing.configPath && fs.existsSync(existing.configPath)) return { configPath: existing.configPath };
  } catch (error) {
    if (!(error instanceof LegacyConfigRequiresReonboardError)) throw error;
    return { configPath: writeDefaultConfig(true) };
  }
  return { configPath: writeDefaultConfig(false) };
}

export async function runOnboard(options: RunOnboardOptions): Promise<OnboardResult> {
  const warnings: string[] = [];
  const log = (message: string) => { if (!options.silent) console.log(message); };
  const { configPath } = ensureConfig();
  const loaded = loadConfig({ configPath });
  let config = structuredClone(loaded.config);
  const configuredWorkspace = config.workspace.projectsBaseDir?.trim() || path.join(config.paths.baseDir, 'workspace');
  const workspaceBaseDir = options.projectsBaseDir
    ? resolveAbsolutePath(options.projectsBaseDir)
    : resolveAbsolutePath(configuredWorkspace);
  let configChanged = false;
  if (config.workspace.projectsBaseDir !== workspaceBaseDir) {
    config.workspace.projectsBaseDir = workspaceBaseDir;
    configChanged = true;
  }

  const orchestrator = ensureOrchestratorId(config, options.orchestratorId);
  config = orchestrator.config;
  configChanged ||= orchestrator.changed;
  if (orchestrator.warning) warnings.push(orchestrator.warning);
  if (configChanged) writeConfigFile(configPath, config);

  const paths = resolvePaths(config);
  ensureBaseState(paths);
  rebuildIndex(paths);

  const seed = resolveRuleSeedSource(options.projectDir);
  let rulesCopied: string[] = [];
  let rulesSkipped: string[] = [];
  if (seed.sourceDir) ({ copied: rulesCopied, skipped: rulesSkipped } = seedRules(seed.sourceDir, paths.rulesDir));
  else warnings.push('No bundled rule templates available. Rules seeding skipped.');

  const pathStabilized = ensureZigrixInPath();
  if (pathStabilized.warning) warnings.push(pathStabilized.warning);
  const stateReady = fs.existsSync(paths.baseDir) && fs.existsSync(paths.indexFile);
  const rulesReady = fs.existsSync(paths.rulesDir) && fs.readdirSync(paths.rulesDir).some((file) => file.endsWith('.md'));
  log('✅ Native Zigrix configuration, state, and rules are ready.');

  return {
    ok: stateReady && rulesReady,
    action: 'onboard',
    baseDir: paths.baseDir,
    workspaceBaseDir,
    configPath,
    paths,
    rulesCopied,
    rulesSkipped,
    pathStabilized,
    warnings,
    checks: {
      zigrixInPath: pathStabilized.alreadyInPath || pathStabilized.symlinkCreated,
      stateReady,
      rulesReady,
    },
  };
}
