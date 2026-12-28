import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: [
      'test/postgres.test.ts',
      'test/capacity.test.ts',
      'test/organization-consumption.test.ts',
      'test/paid-seat-coverage.test.ts',
    ],
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
