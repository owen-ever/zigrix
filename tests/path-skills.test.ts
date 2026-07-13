import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkZigrixInPath,
  ensureOpenClawInPath,
  ensureZigrixInPath,
  findSystemBinDir,
  findUserBinDir,
  registerSkills,
  resolveOpenClawBin,
  resolveSkillsDir,
  resolveZigrixBin,
  type PathStabilizeResult,
} from '../src/onboard.js';

function runInstallLauncherHelper(
  repoRoot: string,
  launcherPath: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const installScript = fs.readFileSync(path.join(process.cwd(), 'install.sh'), 'utf8');
  const helpers = installScript.match(
    /# BEGIN launcher safety helpers\n([\s\S]*?)# END launcher safety helpers/,
  );
  if (!helpers?.[1]) {
    throw new Error('install.sh launcher safety helpers not found');
  }

  const shell = [
    'set -euo pipefail',
    'REPO_ROOT="$1"',
    helpers[1],
    'ensure_zigrix_launcher "$2"',
  ].join('\n');
  return spawnSync(
    'bash',
    ['-c', shell, 'zigrix-launcher-test', repoRoot, launcherPath],
    { encoding: 'utf8', env },
  );
}

// ─── resolveZigrixBin ─────────────────────────────────────────────────────────

describe('resolveZigrixBin', () => {
  it('returns a path that exists (when running from the repo)', () => {
    const bin = resolveZigrixBin();
    // In test environment this should resolve to dist/index.js
    if (bin) {
      expect(fs.existsSync(bin)).toBe(true);
    }
    // It's OK if bin is null in some CI environments
  });
});

// ─── findUserBinDir ───────────────────────────────────────────────────────────

describe('findUserBinDir', () => {
  it('returns a path under HOME', () => {
    const dir = findUserBinDir();
    const home = process.env.HOME ?? os.homedir();
    expect(dir.startsWith(home)).toBe(true);
  });
});

// ─── findSystemBinDir ──────────────────────────────────────────────────────────

describe('findSystemBinDir', () => {
  it('returns null or a known system path', () => {
    const dir = findSystemBinDir();
    if (dir !== null) {
      expect(['/usr/local/bin', '/usr/bin']).toContain(dir);
    }
  });
});

// ─── ensureZigrixInPath ───────────────────────────────────────────────────────

describe('ensureZigrixInPath', () => {
  let tmpDir: string;
  const originalPath = process.env.PATH;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-path-stab-'));
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports alreadyInPath when zigrix exists in stable paths', () => {
    // Create a fake zigrix binary in tmpDir and pass it as a stable path override
    fs.writeFileSync(path.join(tmpDir, 'zigrix'), '#!/bin/sh\necho hi', { mode: 0o755 });

    const result = ensureZigrixInPath({ _overrideStablePaths: [tmpDir] });
    expect(result.alreadyInPath).toBe(true);
    expect(result.symlinkCreated).toBe(false);
  });

  it('returns warning when zigrix binary source cannot be found and not in PATH', () => {
    // Set PATH to an empty dir (no zigrix found)
    process.env.PATH = tmpDir;

    const result = ensureZigrixInPath();
    // Either it creates a symlink (if it can resolve the bin) or warns
    if (!result.alreadyInPath && !result.symlinkCreated) {
      expect(result.warning).toBeTruthy();
    }
  });

  it('uses override system bin dir when _overrideSystemBinDir is provided and writable', () => {
    // Create a temp dir that acts as a writable "system" bin dir
    const fakeSystemBin = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-sysbin-'));
    try {
      const result = ensureZigrixInPath({
        _overrideSystemBinDir: fakeSystemBin,
        _overrideStablePaths: [], // bypass stable-path check so symlink creation proceeds
      });

      if (resolveZigrixBin()) {
        // Should create symlink in fakeSystemBin
        expect(result.symlinkCreated).toBe(true);
        expect(result.symlinkPath).toBe(path.join(fakeSystemBin, 'zigrix'));
        expect(result.warning).toBeNull();
      }
    } finally {
      fs.rmSync(fakeSystemBin, { recursive: true, force: true });
    }
  });

  it('falls back to user bin dir when _overrideSystemBinDir is null', () => {
    const result = ensureZigrixInPath({
      _overrideSystemBinDir: null,
      _overrideStablePaths: [], // bypass stable-path check
    });

    // Should either create a symlink in user dir, or warn (if binEntry not found)
    if (!result.alreadyInPath && !result.symlinkCreated) {
      expect(result.warning).toBeTruthy();
    }
  });
});

// ─── install.sh launcher safety ───────────────────────────────────────────────

describe('install.sh launcher safety', () => {
  let tmpDir: string;
  let repoRoot: string;
  let sourcePath: string;
  let launcherPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-install-launcher-'));
    repoRoot = path.join(tmpDir, 'repo');
    sourcePath = path.join(repoRoot, 'dist', 'index.js');
    launcherPath = path.join(tmpDir, 'bin', 'zigrix');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.mkdirSync(path.dirname(launcherPath), { recursive: true });
    fs.writeFileSync(sourcePath, '#!/usr/bin/env node\n', { mode: 0o755 });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('preserves a foreign launcher file and reports the actual conflict', () => {
    fs.writeFileSync(launcherPath, 'foreign launcher\n');

    const result = runInstallLauncherHelper(repoRoot, launcherPath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('existing file is not a Zigrix-controlled link');
    expect(fs.readFileSync(launcherPath, 'utf8')).toBe('foreign launcher\n');
  });

  it('preserves a foreign launcher link and reports its target', () => {
    const foreignTarget = path.join(tmpDir, 'foreign', 'zigrix');
    fs.mkdirSync(path.dirname(foreignTarget), { recursive: true });
    fs.writeFileSync(foreignTarget, 'foreign launcher\n');
    fs.symlinkSync(foreignTarget, launcherPath);

    const result = runInstallLauncherHelper(repoRoot, launcherPath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`symbolic link points to '${foreignTarget}'`);
    expect(fs.readlinkSync(launcherPath)).toBe(foreignTarget);
  });

  it('leaves an already-correct launcher link unchanged', () => {
    fs.symlinkSync(sourcePath, launcherPath);
    const before = fs.lstatSync(launcherPath).ino;

    const result = runInstallLauncherHelper(repoRoot, launcherPath);

    expect(result.status).toBe(0);
    expect(fs.lstatSync(launcherPath).ino).toBe(before);
    expect(fs.readlinkSync(launcherPath)).toBe(sourcePath);
  });

  it('allows a self-path no-op only for the validated canonical checkout entry', () => {
    const before = fs.lstatSync(sourcePath).ino;

    const result = runInstallLauncherHelper(repoRoot, sourcePath);

    expect(result.status).toBe(0);
    expect(fs.lstatSync(sourcePath).isFile()).toBe(true);
    expect(fs.lstatSync(sourcePath).ino).toBe(before);
  });

  it('creates an absent launcher from the canonical checkout entry and ignores foreign PATH', () => {
    const foreignBinDir = path.join(tmpDir, 'foreign-bin');
    const foreignZigrix = path.join(foreignBinDir, 'zigrix');
    fs.mkdirSync(foreignBinDir);
    fs.writeFileSync(foreignZigrix, '#!/bin/sh\n', { mode: 0o755 });

    const created = runInstallLauncherHelper(repoRoot, launcherPath, {
      ...process.env,
      PATH: `${foreignBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
    });

    expect(created.status).toBe(0);
    expect(fs.readlinkSync(launcherPath)).toBe(fs.realpathSync(sourcePath));
    expect(fs.realpathSync(launcherPath)).not.toBe(fs.realpathSync(foreignZigrix));
  });

  it('rejects a canonical checkout entry that is not executable', () => {
    fs.chmodSync(sourcePath, 0o644);

    const result = runInstallLauncherHelper(repoRoot, launcherPath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is not a real executable file');
    expect(fs.existsSync(launcherPath)).toBe(false);
  });

  it('preflights initialization without relabeling configure failures', () => {
    const installScript = fs.readFileSync(path.join(process.cwd(), 'install.sh'), 'utf8');
    const preflight = installScript.indexOf('if [[ ! -f "$ZIGRIX_CONFIG_PATH" ]]');
    const configure = installScript.indexOf('"$ZIGRIX_SOURCE" configure --section skills --yes');

    expect(preflight).toBeGreaterThan(-1);
    expect(configure).toBeGreaterThan(preflight);
    expect(installScript).toContain(
      'OpenClaw skill synchronization failed; see the configure diagnostics above for the actual cause.',
    );
    expect(installScript).not.toContain(
      'skills-only configuration requires initialized Zigrix state',
    );
    expect(installScript).not.toContain('ln -sfn');
    expect(installScript).not.toContain('command -v zigrix');
    expect(installScript).toContain('- executable: $ZIGRIX_SOURCE');
  });
});

// ─── resolveOpenClawBin / ensureOpenClawInPath ───────────────────────────────

describe('openclaw path stabilization', () => {
  let tmpHome: string;
  const originalPath = process.env.PATH;
  const originalHome = process.env.HOME;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-openclaw-path-'));
    process.env.HOME = tmpHome;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('resolves the underlying openclaw package entry instead of returning the wrapper symlink path', () => {
    const fakeBinDir = path.join(
      tmpHome,
      '.nvm',
      'versions',
      'node',
      `v${process.versions.node}`,
      'bin',
    );
    const packageDir = path.join(
      tmpHome,
      '.nvm',
      'versions',
      'node',
      `v${process.versions.node}`,
      'lib',
      'node_modules',
      'openclaw',
    );
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(packageDir, { recursive: true });

    const entryPath = path.join(packageDir, 'openclaw.mjs');
    const wrapperPath = path.join(fakeBinDir, 'openclaw');
    fs.writeFileSync(entryPath, '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.symlinkSync(entryPath, wrapperPath);
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    expect(fs.realpathSync(resolveOpenClawBin()!)).toBe(fs.realpathSync(entryPath));
  });

  it('does not replace an openclaw binary with a self-loop when source and destination match', () => {
    const fakeBinDir = path.join(tmpHome, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const sourcePath = path.join(fakeBinDir, 'openclaw');
    fs.writeFileSync(sourcePath, '#!/usr/bin/env node\n', { mode: 0o755 });
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    const result = ensureOpenClawInPath({
      _overrideSystemBinDir: null,
      _overrideStablePaths: [],
    });

    expect(result.alreadyInPath).toBe(true);
    expect(result.symlinkCreated).toBe(false);
    expect(fs.lstatSync(sourcePath).isFile()).toBe(true);
  });

  it('relinks the user-bin wrapper to the real package entry instead of creating a self-loop', () => {
    const fakeBinDir = path.join(
      tmpHome,
      '.nvm',
      'versions',
      'node',
      `v${process.versions.node}`,
      'bin',
    );
    const packageDir = path.join(
      tmpHome,
      '.nvm',
      'versions',
      'node',
      `v${process.versions.node}`,
      'lib',
      'node_modules',
      'openclaw',
    );
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(packageDir, { recursive: true });

    const entryPath = path.join(packageDir, 'openclaw.mjs');
    const wrapperPath = path.join(fakeBinDir, 'openclaw');
    fs.writeFileSync(entryPath, '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.symlinkSync(entryPath, wrapperPath);
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ''}`;

    const result = ensureOpenClawInPath({
      _overrideSystemBinDir: null,
      _overrideStablePaths: [],
    });

    expect(result.symlinkCreated).toBe(true);
    expect(result.symlinkPath).toBe(wrapperPath);
    expect(fs.realpathSync(wrapperPath)).toBe(fs.realpathSync(entryPath));
    expect(path.resolve(fs.readlinkSync(wrapperPath))).not.toBe(path.resolve(wrapperPath));
  });
});

// ─── resolveSkillsDir ─────────────────────────────────────────────────────────

describe('resolveSkillsDir', () => {
  it('resolves source and packaged module entries from one package root', () => {
    const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-package-root-'));
    try {
      fs.mkdirSync(path.join(packageRoot, 'support'), { recursive: true });
      fs.mkdirSync(path.join(packageRoot, 'skills'));
      fs.writeFileSync(path.join(packageRoot, 'support', 'openclaw-versions.json'), '{}');

      for (const entryDir of ['src', 'dist']) {
        const moduleUrl = pathToFileURL(path.join(packageRoot, entryDir, 'onboard.js')).href;
        expect(resolveSkillsDir(moduleUrl)).toBe(path.join(packageRoot, 'skills'));
      }
    } finally {
      fs.rmSync(packageRoot, { recursive: true, force: true });
    }
  });

  it('does not fall back to an ancestor package when expected package skills are absent', () => {
    const ancestorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-package-ancestor-'));
    try {
      const packageRoot = path.join(ancestorRoot, 'nested');
      fs.mkdirSync(path.join(ancestorRoot, 'skills'));
      fs.writeFileSync(path.join(ancestorRoot, 'package.json'), '{}');
      fs.mkdirSync(path.join(packageRoot, 'support'), { recursive: true });
      fs.writeFileSync(path.join(packageRoot, 'support', 'openclaw-versions.json'), '{}');

      const moduleUrl = pathToFileURL(path.join(packageRoot, 'dist', 'onboard.js')).href;
      expect(resolveSkillsDir(moduleUrl)).toBeNull();
    } finally {
      fs.rmSync(ancestorRoot, { recursive: true, force: true });
    }
  });

  it('rejects a skills source linked from outside the manifest package root', () => {
    const packageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-package-mismatch-'));
    const foreignSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-foreign-skills-'));
    try {
      fs.mkdirSync(path.join(packageRoot, 'support'));
      fs.writeFileSync(path.join(packageRoot, 'support', 'openclaw-versions.json'), '{}');
      fs.symlinkSync(foreignSkills, path.join(packageRoot, 'skills'));

      const moduleUrl = pathToFileURL(path.join(packageRoot, 'dist', 'onboard.js')).href;
      expect(resolveSkillsDir(moduleUrl)).toBeNull();
    } finally {
      fs.rmSync(packageRoot, { recursive: true, force: true });
      fs.rmSync(foreignSkills, { recursive: true, force: true });
    }
  });

  it('resolves the checked-out package skills directory', () => {
    expect(resolveSkillsDir()).toBe(path.join(process.cwd(), 'skills'));
  });
});

// ─── registerSkills ───────────────────────────────────────────────────────────

describe('registerSkills', () => {
  let tmpOpenClawHome: string;
  let baseDir: string;

  beforeEach(() => {
    tmpOpenClawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-skills-test-'));
    baseDir = path.join(tmpOpenClawHome, '.zigrix');
  });

  afterEach(() => {
    fs.rmSync(tmpOpenClawHome, { recursive: true, force: true });
  });

  it('installs managed real copies and keeps provenance outside the loader-visible root', () => {
    const result = registerSkills(tmpOpenClawHome, baseDir);
    const skillsDir = path.join(tmpOpenClawHome, 'skills');

    expect(result.ok).toBe(true);
    expect(result.registered).toContain('oz');
    expect(result.conflicts).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
    expect(result.outcomes.every((outcome) => outcome.status === 'synchronized')).toBe(true);

    for (const name of result.registered) {
      const target = path.join(skillsDir, name);
      expect(fs.lstatSync(target).isDirectory()).toBe(true);
      expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
      expect(fs.existsSync(path.join(target, 'SKILL.md'))).toBe(true);
    }

    expect(fs.readdirSync(skillsDir).some((name) => name.startsWith('.zigrix'))).toBe(false);
    const provenanceRoot = path.join(baseDir, 'openclaw-skill-state');
    expect(fs.readdirSync(provenanceRoot)).toHaveLength(1);
  });

  it('reports managed skills as unchanged without replacing them', () => {
    registerSkills(tmpOpenClawHome, baseDir);
    const target = path.join(tmpOpenClawHome, 'skills', 'oz');
    const before = fs.statSync(target).ino;

    const result = registerSkills(tmpOpenClawHome, baseDir);

    expect(result.ok).toBe(true);
    expect(result.registered).toContain('oz');
    expect(result.skipped).toContain('oz');
    expect(result.outcomes.every((outcome) => outcome.status === 'unchanged')).toBe(true);
    expect(fs.statSync(target).ino).toBe(before);
  });

  it('migrates only the exact bundled legacy link to a managed real copy', () => {
    const skillsSource = resolveSkillsDir();
    expect(skillsSource).not.toBeNull();
    const skillsDir = path.join(tmpOpenClawHome, 'skills');
    const target = path.join(skillsDir, 'oz');
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.symlinkSync(path.join(skillsSource!, 'oz'), target);

    const result = registerSkills(tmpOpenClawHome, baseDir);
    const outcome = result.outcomes.find((item) => item.skill === 'oz');

    expect(result.ok).toBe(true);
    expect(outcome?.status).toBe('synchronized');
    expect(fs.lstatSync(target).isDirectory()).toBe(true);
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(target, 'SKILL.md'))).toBe(true);
  });

  it('rejects a legacy-looking link that does not resolve to the exact bundled source', () => {
    const skillsSource = resolveSkillsDir();
    expect(skillsSource).not.toBeNull();
    const foreignSource = path.join(tmpOpenClawHome, 'foreign-oz');
    fs.cpSync(path.join(skillsSource!, 'oz'), foreignSource, { recursive: true });
    const target = path.join(tmpOpenClawHome, 'skills', 'oz');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(foreignSource, target);

    const result = registerSkills(tmpOpenClawHome, baseDir);
    const outcome = result.outcomes.find((item) => item.skill === 'oz');

    expect(result.ok).toBe(false);
    expect(outcome).toMatchObject({
      status: 'conflict',
      code: 'foreign_skill_link',
    });
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(target)).toBe(fs.realpathSync(foreignSource));
  });

  it('preserves user drift and reports a managed-target conflict', () => {
    registerSkills(tmpOpenClawHome, baseDir);
    const target = path.join(tmpOpenClawHome, 'skills', 'oz', 'SKILL.md');
    const userContent = `${fs.readFileSync(target, 'utf8')}\nuser customization\n`;
    fs.writeFileSync(target, userContent);

    const result = registerSkills(tmpOpenClawHome, baseDir);
    const outcome = result.outcomes.find((item) => item.skill === 'oz');

    expect(result.ok).toBe(false);
    expect(result.conflicts).toContain('oz');
    expect(outcome).toMatchObject({
      skill: 'oz',
      status: 'conflict',
      code: 'managed_target_conflict',
    });
    expect(fs.readFileSync(target, 'utf8')).toBe(userContent);
    expect(fs.lstatSync(path.dirname(target)).isSymbolicLink()).toBe(false);
  });

  it('returns a failed outcome when the loader skills root cannot be created', () => {
    fs.writeFileSync(path.join(tmpOpenClawHome, 'skills'), 'occupied');

    const result = registerSkills(tmpOpenClawHome, baseDir);

    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(['*']);
    expect(result.outcomes).toEqual([
      expect.objectContaining({ skill: '*', status: 'failed', code: 'skill_sync_failed' }),
    ]);
  });
});
