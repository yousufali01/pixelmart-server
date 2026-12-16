import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./tests/setup.js'],
    include: ['tests/**/*.test.js'],
    testTimeout: 15_000,
    // mongodb-memory-server may download a MongoDB binary on first run
    hookTimeout: 180_000,
  },
});
