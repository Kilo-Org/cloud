import { defineConfig } from 'vitest/config';

// Unit tests - run in Node (fast, no Workers runtime needed)
export default defineConfig({
  test: {
    testTimeout: 15_000,
    name: 'unit',
    globals: true,
    environment: 'node',
    include: ['test/unit/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['test/integration/**/*.test.ts'],
  },
});
