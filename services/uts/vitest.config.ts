import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';
import { NODE_RUNTIME_TEST_FILES, WORKERS_UNIT_TEST_FILES } from './test/vitest-suites';

export default defineConfig({
  resolve: {
    // The bot-token runtime test imports `packages/web-shared` by path, and that package resolves
    // its workspace dependencies through its own `node_modules`. Point them at their sources so
    // the Workers suite also resolves them under a filtered install that omits that package.
    alias: [
      {
        find: /^@kilocode\/verify$/,
        replacement: fileURLToPath(
          new URL('../../packages/verify/src/index.ts', import.meta.url).href
        ),
      },
      {
        find: /^@kilocode\/uts-contracts$/,
        replacement: fileURLToPath(
          new URL('../../packages/uts-contracts/src/index.ts', import.meta.url).href
        ),
      },
      {
        find: /^@kilocode\/auto-routing-contracts$/,
        replacement: fileURLToPath(
          new URL('../../packages/auto-routing-contracts/src/index.ts', import.meta.url).href
        ),
      },
    ],
  },
  plugins: [
    pgCjsDependenciesPlugin(),
    cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } }),
  ],
  test: {
    include: [
      'test/runtime/**/*.test.ts',
      ...WORKERS_UNIT_TEST_FILES,
      // Node-compatible provider spec test the unit and default commands both run.
      'test/unit/signin-providers.test.ts',
    ],
    exclude: [...NODE_RUNTIME_TEST_FILES],
    testTimeout: 20_000,
    // Each Workers test file runs its own workerd process, and a cold signer or feed object
    // generates keys on first use. Even a few concurrent runtimes starve those cold calls and
    // timing-sensitive deadlines on busy runners, so keep at most two test processes at once.
    maxWorkers: Math.min(2, Math.max(1, Math.floor(availableParallelism() / 2))),
    // Vitest's persistent module cache marks transformed modules as cached and the Workers pool
    // inlines all of a test's cached import graph into one runner WebSocket message. A large test
    // file late in the run exceeds workerd's message limit and closes the runner, so let the pool
    // stream modules one at a time instead.
    fsModuleCache: false,
    // Console calls write to the runtime's output instead of going to vitest as worker RPC calls.
    // A console call inside a Durable Object is sent on that object's behalf; when a test aborts
    // the object (`state.abort`) before the send lands, the send is cancelled and the call never
    // gets an answer. Vitest waits for every pending call, with no timeout, before it ends a test
    // file, so the run would hang there while the object's alarm keeps running.
    disableConsoleIntercept: true,
  },
});
