import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./dashboard/src', import.meta.url)),
      react: fileURLToPath(new URL('./node_modules/react', import.meta.url)),
      'react-dom': fileURLToPath(new URL('./node_modules/react-dom', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    runner: fileURLToPath(
      new URL('./tests/helpers/reporter-acknowledged-runner.ts', import.meta.url),
    ),
    // Durable crash/retry scenarios take up to three minutes on Darwin.
    testTimeout: 600_000,
  },
});
