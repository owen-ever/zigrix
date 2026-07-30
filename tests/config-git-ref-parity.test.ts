import { describe, expect, it } from 'vitest';

import { buildDefaultConfig } from '../src/config/defaults.js';
import { zigrixConfigJsonSchema, zigrixConfigSchema } from '../src/config/schema.js';

const IDENTITY = 'a'.repeat(64);

/** The published JSON Schema pattern for a repository default base ref. */
function publishedPattern(): RegExp {
  const schema = zigrixConfigJsonSchema as unknown as {
    properties: {
      repositories: {
        patternProperties: Record<string, { properties: { defaultBaseRef: { pattern: string; maxLength: number } } }>;
      };
    };
  };
  const entry = Object.values(schema.properties.repositories.patternProperties)[0]!;
  return new RegExp(entry.properties.defaultBaseRef.pattern, 'u');
}
function publishedIdentityPattern(): RegExp {
  const schema = zigrixConfigJsonSchema as unknown as {
    properties: { repositories: { patternProperties: Record<string, unknown> } };
  };
  return new RegExp(Object.keys(schema.properties.repositories.patternProperties)[0]!, 'u');
}


/** Whether the runtime Zod validator accepts the ref. */
function runtimeAccepts(ref: string): boolean {
  const config = buildDefaultConfig('/tmp/zigrix-ref-parity') as Record<string, unknown>;
  return zigrixConfigSchema.safeParse({ ...config, repositories: { [IDENTITY]: { defaultBaseRef: ref } } }).success;
}

describe('repository default base ref validator parity', () => {
  const valid = ['main', 'release', 'feature/login', 'v1.2.3', 'release-2026', 'a'];
  const invalid = [
    '@',              // bare at-sign
    '.hidden',        // leading dot
    'feature/.hidden', // dot-prefixed nested component
    'feature/.git',    // dot-prefixed nested component
    'release.',       // trailing dot
    '/leading',       // leading slash
    'trailing/',      // trailing slash
    'a..b',           // double dot
    'ref@{0}',        // reflog syntax
    'a//b',           // double slash
    'has space',
    'tilde~1',
    'caret^1',
    'colon:name',
    'question?',
    'star*',
    'bracket[0]',
    'back\\slash',
    'feature.lock',   // .lock component
    'a/b.lock',
  ];

  it.each(valid)('accepts %s in both validators', (ref) => {
    expect(runtimeAccepts(ref)).toBe(true);
    expect(publishedPattern().test(ref)).toBe(true);
  });

  it.each(invalid)('rejects %s in both validators', (ref) => {
    expect(runtimeAccepts(ref)).toBe(false);
    expect(publishedPattern().test(ref)).toBe(false);
  });

  it('rejects control characters in both validators', () => {
    for (const ref of ['bad\u0000ref', 'bad\u001fref', 'bad\u007fref']) {
      expect(runtimeAccepts(ref)).toBe(false);
      expect(publishedPattern().test(ref)).toBe(false);
    }
  });
  it.each(['A'.repeat(64), `${'a'.repeat(63)}A`])('rejects non-canonical repository identity %s in both schemas', (identity) => {
    const config = buildDefaultConfig('/tmp/zigrix-ref-parity') as Record<string, unknown>;
    expect(zigrixConfigSchema.safeParse({ ...config, repositories: { [identity]: { defaultBaseRef: 'main' } } }).success).toBe(false);
    expect(publishedIdentityPattern().test(identity)).toBe(false);
  });
});
