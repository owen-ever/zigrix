import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function diagnostics(environment: string): number[] {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zigrix-env-types-'));
  const fixture = path.join(directory, 'environment.mts');
  fs.writeFileSync(
    fixture,
    `
    import { execFileSync, spawn, spawnSync } from 'node:child_process';
    const env = ${environment};
    const output: string = execFileSync('/bin/echo', [], { encoding: 'utf8', env });
    const result: string = spawnSync('/bin/echo', [], { encoding: 'utf8', env }).stdout;
    spawn('/bin/echo', [], { env });
    void output; void result;
  `,
  );
  try {
    const program = ts.createProgram(
      [
        fixture,
        path.join(root, 'node_modules/next/types/global.d.ts'),
        path.join(root, 'dashboard/src/types/subprocess-environment.d.ts'),
      ],
      {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        types: ['node'],
        typeRoots: [path.join(root, 'node_modules/@types')],
      },
    );
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => diagnostic.code);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

describe('isolated subprocess environment types under Next.js', () => {
  it('accepts empty and custom environment dictionaries without inheriting NODE_ENV', () => {
    expect(diagnostics('{}')).toEqual([]);
    expect(diagnostics("{ PATH: '/usr/bin:/bin', CUSTOM_MODE: 'fixture' }")).toEqual([]);
  });

  it('still rejects non-string environment values', () => {
    const errors = diagnostics('{ CUSTOM_MODE: 42 }');
    expect(errors).toHaveLength(3);
    expect(errors.every((code) => code === 2769)).toBe(true);
  });
});
