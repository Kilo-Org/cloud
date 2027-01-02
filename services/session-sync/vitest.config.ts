import { readFileSync } from 'node:fs';
import { URL } from 'node:url';

import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { parse } from 'jsonc-parser';
import { configDefaults, defineConfig } from 'vitest/config';
import { z } from 'zod';
import { testStsWorker } from '../sts/test/worker-bundle-fixture';
import { pgCjsDependenciesPlugin } from '../cloud-agent-next/test/helpers/pg-cjs-plugin.js';
import { sessionSyncClientFixture } from './test/internal-client-fixture';
import { sessionSyncTestSecrets } from './test/sts-secrets';

const { vars: bindings } = z
  .object({ vars: z.record(z.string(), z.string()) })
  .parse(parse(readFileSync(new URL('./wrangler.test.jsonc', import.meta.url), 'utf8')));

const stsWorker = testStsWorker('session-sync', sessionSyncTestSecrets);
const clientFixture = sessionSyncClientFixture();

// Every suite runs in the Workers runtime against real Durable Object and R2 bindings.
export default defineConfig({
  plugins: [
    pgCjsDependenciesPlugin(),
    cloudflareTest({
      wrangler: { configPath: './wrangler.test.jsonc' },
      remoteBindings: false,
      miniflare: {
        bindings,
        serviceBindings: { ...stsWorker.serviceBindings, ...clientFixture.serviceBindings },
        workers: [...stsWorker.workers, ...clientFixture.workers],
      },
    }),
  ],
  test: {
    testTimeout: 15_000,
    globals: true,
    env: { SESSION_SYNC_MEASURE_URL: process.env.SESSION_SYNC_MEASURE_URL ?? '' },
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, 'test/postgres/**'],
  },
});
