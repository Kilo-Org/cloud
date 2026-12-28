import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 15_000,
    name: 'unit',
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
});
