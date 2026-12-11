import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/postgres/**/*.test.ts', 'test/sql-sanitize.test.ts'],
    testTimeout: 60_000,
  },
});
