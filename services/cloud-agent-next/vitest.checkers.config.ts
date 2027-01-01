import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'checkers',
    globals: true,
    environment: 'node',
    include: ['scripts/check-duplication.test.ts', 'scripts/duplication-budget.test.ts'],
  },
});
