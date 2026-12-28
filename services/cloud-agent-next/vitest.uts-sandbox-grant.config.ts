import { defineConfig } from 'vitest/config';
import workers from './vitest.workers.config.js';

// The C5 sandbox grant through the real Session DO against a running development UTS mint Worker
// (test/uts-sandbox-grant/session-do-grant.test.ts). Not part of the default suites: it needs that
// Worker and its seeded local identity store.
export default defineConfig({
  ...workers,
  test: {
    ...workers.test,
    name: 'uts-sandbox-grant',
    include: ['test/uts-sandbox-grant/**/*.test.ts'],
  },
});
