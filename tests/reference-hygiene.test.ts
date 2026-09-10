import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const allowedExtensions = new Set(['.md', '.ts', '.tsx', '.js', '.json', '.sh']);
const generatedDirs = ['.omo', 'artifacts'];
const ignoredDirs = new Set([
  '.git',
  '.gjc',
  'node_modules',
  'dist',
  '.next',
  'coverage',
  '.scratch',
  ...generatedDirs,
]);
const ignoredFiles = new Set(['tests/reference-hygiene.test.ts']);
const blockedPatterns: Array<{ label: string; regex: RegExp }> = [
  { label: 'owner absolute path leak', regex: /\/Users\/janos\// },
  { label: 'legacy orchestration rules path', regex: /orchestration\/rules\// },
  { label: 'legacy workspace orchestration path', regex: /workspace\/orchestration/ },
  { label: 'openclaw workspace runtime path leak', regex: /<OPENCLAW_HOME>\/workspace/ },
  { label: 'external personal policy path leak', regex: /public-knowledge\/policies/ },
  {
    label: 'legacy zig agent ids',
    regex: /\b(pro-zig|qa-zig|front-zig|back-zig|sec-zig|sys-zig)\b/,
  },
  { label: 'legacy python subtree reference', regex: /legacy-python/ },
  {
    label: 'legacy orchestration helper reference',
    regex:
      /\b(dev_start\.py|dev_finalize\.py|orch_prepare_worker\.py|orch_register_worker\.py|orch_complete_worker\.py)\b/,
  },
];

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
  return acc;
}

describe('reference hygiene', () => {
  it('does not ship stale local/private path contracts in source, rules, docs, or tests', () => {
    // Agent state and verification output are not maintained source. Verify
    // their package exclusion rather than inspecting private runtime records.
    const packed = z
      .array(
        z.object({
          files: z.array(z.object({ path: z.string() })),
        }),
      )
      .parse(
        JSON.parse(
          execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
            cwd: repoRoot,
            encoding: 'utf8',
          }),
        ),
      );
    expect(packed).toHaveLength(1);
    const generatedInPackage = packed
      .flatMap((entry) => entry.files)
      .filter((file) =>
        generatedDirs.some(
          (directory) => file.path === directory || file.path.startsWith(`${directory}/`),
        ),
      );
    expect(generatedInPackage).toEqual([]);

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
});
