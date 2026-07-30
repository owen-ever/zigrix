import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigJsonSchema, zigrixConfigSchema } from '../src/config/schema.js';

function runtimeAccepts(config: unknown): boolean {
  return zigrixConfigSchema.safeParse(config).success;
}

function publishedAccepts(config: unknown): boolean {
  return z.fromJSONSchema(zigrixConfigJsonSchema).safeParse(config).success;
}

describe('published configuration schema parity', () => {
  const baseConfig = () => buildDefaultConfig('/tmp/zigrix-config-schema-parity');
  const configWithDefaultBaseRef = (defaultBaseRef: string) => ({
    ...baseConfig(),
    repositories: {
      ['0'.repeat(64)]: { defaultBaseRef },
    },
  });

  const invalidGitRefs = [
    '',
    '@',
    '/main',
    'main/',
    'main.',
    '.main',
    'release/.main',
    'release/main.',
    'release/.main/next',
    'release/main./next',
    'release/main.lock',
    'release/main.lock/next',
    'release/main/next.lock',
    'release..candidate',
    'release/branch..candidate',
    'release@{candidate}',
    'release/branch@{candidate}',
    'release//candidate',
    'release/branch//candidate',
    ...[...' ~^:?*[\\'].map((character) => `release${character}candidate`),
    ...Array.from({ length: 0x21 }, (_, code) => `release${String.fromCodePoint(code)}candidate`),
    'release\u007fcandidate',
    'a'.repeat(256),
  ];

  const validGitRefs = [
    'main',
    'release/candidate',
    'release-1.2/candidate_3',
    'refs/heads/feature.branch',
    '@main',
  ];
  it.each([
    ['a complete valid configuration', (config: any) => config],
    ['a missing required repositories section', (config: any) => { const { repositories: _repositories, ...withoutRepositories } = config; return withoutRepositories; }],
    ['an invalid template format', (config: any) => ({ ...config, templates: { ...config.templates, workerPrompt: { ...config.templates.workerPrompt, format: 'html' } } })],
    ['an out-of-range JSON indentation', (config: any) => ({ ...config, runtime: { ...config.runtime, jsonIndent: 9 } })],
    ['an unknown top-level field', (config: any) => ({ ...config, unexpected: true })],
    ['an empty configured runtime path', (config: any) => ({ ...config, paths: { ...config.paths, baseDir: '' } })],
  ])('accepts or rejects %s identically', (_label, mutate) => {
    const config = mutate(baseConfig());
    expect(publishedAccepts(config)).toBe(runtimeAccepts(config));
  });

  it('publishes typed templates and runtime sections from the runtime schema', () => {
    const schema = zigrixConfigJsonSchema as { properties?: Record<string, { type?: string; properties?: Record<string, unknown> }>; required?: string[] };

    expect(schema.required).toContain('repositories');
    expect(schema.properties?.templates).toMatchObject({ type: 'object', properties: { workerPrompt: expect.any(Object), finalReport: expect.any(Object) } });
    expect(schema.properties?.runtime).toMatchObject({ type: 'object', properties: { outputMode: expect.any(Object), jsonIndent: expect.any(Object) } });
  });
  it.each(invalidGitRefs)('rejects invalid Git ref %j in both schemas', (defaultBaseRef) => {
    const config = configWithDefaultBaseRef(defaultBaseRef);

    expect(runtimeAccepts(config)).toBe(false);
    expect(publishedAccepts(config)).toBe(false);
  });

  it.each(validGitRefs)('accepts valid Git ref %j in both schemas', (defaultBaseRef) => {
    const config = configWithDefaultBaseRef(defaultBaseRef);

    expect(runtimeAccepts(config)).toBe(true);
    expect(publishedAccepts(config)).toBe(true);
  });
});
