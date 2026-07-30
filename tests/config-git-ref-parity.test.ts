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
});
