import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const allowedExtensions = new Set(['.md', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.sh', '.yml', '.yaml']);
const extraFiles = new Set(['install.sh', 'compose.e2e.yml', 'Dockerfile.e2e']);
const ignoredDirs = new Set(['.git', '.gjc', '.omx', 'artifacts', 'node_modules', 'dist', '.next', 'coverage', '.scratch']);
const ignoredFiles = new Set(['tests/reference-hygiene.test.ts']);
const gateDefinitionFiles = new Set([
  'docs/quality/pack-size-baseline.json',
  'docs/quality/pack-size-baseline.md',
  'tests/pack-size-gate.test.ts',
]);
/** Read-only historical archives: allowlisted references stay permitted even when they name removed assets. */
const historicalDocFiles = new Set([
  'CHANGELOG.md',
  'docs/node-configurable-platform-plan-2026-03-13.md',
  'docs/research-scorecard-2026-03-13.md',
  'docs/ten-out-of-ten-plan-2026-03-13.md',
]);
const blockedPatterns: Array<{ label: string; regex: RegExp }> = [
  { label: 'owner absolute path leak', regex: /\/Users\/janos\// },
  { label: 'legacy orchestration rules path', regex: /orchestration\/rules\// },
  { label: 'legacy workspace orchestration path', regex: /workspace\/orchestration/ },
  { label: 'openclaw workspace runtime path leak', regex: /<OPENCLAW_HOME>\/workspace/ },
  { label: 'external personal policy path leak', regex: /public-knowledge\/policies/ },
  { label: 'legacy zig agent ids', regex: /\b(pro-zig|qa-zig|front-zig|back-zig|sec-zig|sys-zig)\b/ },
  { label: 'legacy python subtree reference', regex: /legacy-python/ },
  { label: 'legacy orchestration helper reference', regex: /\b(dev_start\.py|dev_finalize\.py|orch_prepare_worker\.py|orch_register_worker\.py|orch_complete_worker\.py)\b/ },
];
const openClawAllowlist: Array<{
  label: string;
  path: string;
  reference: RegExp;
}> = [
  { label: 'legacy generation literal in task model', path: 'src/state/task-model.ts', reference: /\blegacy-openclaw\b|Legacy OpenClaw/ },
  { label: 'legacy generation literal in task commands', path: 'src/state/task-commands.ts', reference: /\blegacy-openclaw\b|Legacy OpenClaw/ },
  { label: 'legacy generation literal in task store', path: 'src/state/task-store.ts', reference: /\blegacy-openclaw\b|Legacy OpenClaw/ },
  { label: 'legacy generation literal in tasks', path: 'src/state/tasks.ts', reference: /\blegacy-openclaw\b|Legacy OpenClaw/ },
  { label: 'legacy config detector', path: 'src/config/load.ts', reference: /\bopenclaw\b/i },
  { label: 'config cutover compatibility test', path: 'tests/config-cutover.test.ts', reference: /\bopenclaw\b/i },
  { label: 'generation guard compatibility test', path: 'tests/generation-guard.test.ts', reference: /\bopenclaw\b/i },
  { label: 'migration import compatibility test', path: 'tests/migrate-import-orchestration.test.ts', reference: /\bopenclaw\b/i },
  { label: 'onboard compatibility test', path: 'tests/onboard.test.ts', reference: /\bopenclaw\b/i },
  { label: 'reset doctor compatibility test', path: 'tests/reset-doctor.test.ts', reference: /\bopenclaw\b/i },
  { label: 'runtime CLI golden-path compatibility test', path: 'tests/runtime-cli-golden-path.test.ts', reference: /\bopenclaw\b/i },
  { label: 'superseded product decision', path: 'docs/product-decisions.md', reference: /\bopenclaw\b/i },
  { label: 'uninstall migration guidance', path: 'docs/uninstall.md', reference: /\bopenclaw\b/i },
  { label: 'historical release notes', path: 'CHANGELOG.md', reference: /\bopenclaw\b|skills\//i },
  { label: 'dated node platform planning archive', path: 'docs/node-configurable-platform-plan-2026-03-13.md', reference: /\bopenclaw\b|skills\//i },
  { label: 'dated research scorecard archive', path: 'docs/research-scorecard-2026-03-13.md', reference: /\bopenclaw\b|skills\//i },
  { label: 'dated ten-out-of-ten planning archive', path: 'docs/ten-out-of-ten-plan-2026-03-13.md', reference: /\bopenclaw\b|skills\//i },
  { label: 'README migration guidance', path: 'README.md', reference: /pre-major|legacy_config_requires_reonboard|read-only|removed|legacy/i },
  { label: 'install migration guidance', path: 'docs/install.md', reference: /pre-major|legacy_config_requires_reonboard|read-only|removed|legacy/i },
  { label: 'config schema migration guidance', path: 'docs/config-schema.md', reference: /pre-major|legacy_config_requires_reonboard|read-only|removed|legacy/i },
  { label: 'pack gate JSON forbidden-asset configuration', path: 'docs/quality/pack-size-baseline.json', reference: /skills\/|support\/openclaw-versions\.json/i },
  { label: 'pack gate Markdown forbidden-asset configuration', path: 'docs/quality/pack-size-baseline.md', reference: /skills\/|support\/openclaw-versions\.json/i },
  { label: 'pack gate forbidden-asset fixture', path: 'tests/pack-size-gate.test.ts', reference: /(?:skills\/|support\/openclaw-versions\.json)/i },
];

const prohibitedOpenClawReferences: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'OpenClaw import or require',
    regex: /\b(?:import\s*(?:\(\s*|(?:[\w*{},\s]+?\s+from\s*)?['"])|require\s*\(\s*['"])[^'"]*\bopenclaw\b/i,
  },
  {
    label: 'OpenClaw process spawn',
    regex: /\b(?:spawn|spawnSync|exec|execFile|fork)\s*\([^)]*['"`]openclaw\b/i,
  },
  {
    label: 'OpenClaw binary lookup',
    regex: /\b(?:command\s+-v|which)\s+openclaw\b/i,
  },
  {
    label: 'OpenClaw skill or support asset',
    regex: /\b(?:skills\/|support\/openclaw-versions\.json)/i,
  },
];

function allowedOpenClawReference(rel: string, line: string): number {
  return openClawAllowlist.findIndex(
    (entry) => entry.path === rel && entry.reference.test(line),
  );
}

function collectOpenClawReferenceHits(files: string[]): string[] {
  const hits: string[] = [];
  const allowlistUses = new Array(openClawAllowlist.length).fill(0);

  for (const file of files) {
    const rel = path.relative(repoRoot, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);

    lines.forEach((line, index) => {
      if (!/\bopenclaw\b/i.test(line) && !/skills\/|support\/openclaw-versions\.json/i.test(line)) {
        return;
      }

      const prohibited = prohibitedOpenClawReferences.find((entry) => entry.regex.test(line));
      if (prohibited && !gateDefinitionFiles.has(rel) && !historicalDocFiles.has(rel)) {
        hits.push(`${rel}:${index + 1} [${prohibited.label}] ${line.trim()}`);
        return;
      }

      const allowlistIndex = allowedOpenClawReference(rel, line);
      if (allowlistIndex >= 0) {
        allowlistUses[allowlistIndex] += 1;
        return;
      }

      hits.push(
        `${rel}:${index + 1} [unapproved OpenClaw reference] ${line.trim()}`,
      );
    });
  }

  openClawAllowlist.forEach((entry, index) => {
    if (allowlistUses[index] === 0) {
      hits.push(`[stale OpenClaw allowlist row: ${entry.label}]`);
    }
  });

  return hits;
}

function collectPackagingOpenClawHits(): string[] {
  const hits: string[] = [];
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    files?: unknown;
    keywords?: unknown;
  };
  const packageValues = [
    ...(Array.isArray(packageJson.files) ? packageJson.files : []),
    ...(Array.isArray(packageJson.keywords) ? packageJson.keywords : []),
  ];

  for (const value of packageValues) {
    if (typeof value === 'string' && /\bopenclaw\b|\bskills\b/i.test(value)) {
      hits.push(`package.json [OpenClaw package entry] ${value}`);
    }
  }

  const installer = fs.readFileSync(path.join(repoRoot, 'install.sh'), 'utf8');
  installer.split(/\r?\n/).forEach((line, index) => {
    if (/\bopenclaw\b|\bskills?\b/i.test(line)) {
      hits.push(`install.sh:${index + 1} [OpenClaw installer reference] ${line.trim()}`);
    }
  });

  return hits;
}

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoredDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, acc);
      continue;
    }
    if (allowedExtensions.has(path.extname(entry.name))) {
      const rel = path.relative(repoRoot, full);
      if (!ignoredFiles.has(rel)) acc.push(full);
    }
  }
  if (dir === repoRoot) {
    for (const rel of extraFiles) {
      const full = path.join(repoRoot, rel);
      if (fs.statSync(full).isFile() && !ignoredFiles.has(rel) && !acc.includes(full)) {
        acc.push(full);
      }
    }
  }
  return acc;
}

describe('reference hygiene', () => {
  it('does not ship stale local/private path contracts in source, rules, docs, or tests', () => {
    const files = walk(repoRoot);
    const hits: string[] = [];

    for (const file of files) {
      const rel = path.relative(repoRoot, file);
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/);

      lines.forEach((line, idx) => {
        for (const pattern of blockedPatterns) {
          if (pattern.regex.test(line)) {
            hits.push(`${rel}:${idx + 1} [${pattern.label}] ${line.trim()}`);
          }
        }
      });
    }

    expect(hits).toEqual([]);
  });
  it('permits only centralized legacy OpenClaw compatibility references', () => {
    expect(collectOpenClawReferenceHits(walk(repoRoot))).toEqual([]);
    expect(collectPackagingOpenClawHits()).toEqual([]);
  });
});
