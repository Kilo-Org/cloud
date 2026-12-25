import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 15_000,
    environment: 'node',
    include: ['src/**/*.node.test.ts'],
  },
});
